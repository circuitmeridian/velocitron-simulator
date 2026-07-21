import { readFile, rm, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { expect, test, type Page } from "@playwright/test";

// Every test in this file drives the workspace-mode server (a second web server
// started by playwright.config.ts on port 4174 with VELOCITRON_WORKSPACE set to
// the fixture directory). The default 4173 server keeps serving the single-editor
// UX for simulator.spec.ts.
test.use({ baseURL: "http://127.0.0.1:4174" });

const FIXTURE_DIR = fileURLToPath(new URL("fixtures/workspace", import.meta.url));
const scratchPath = `${FIXTURE_DIR}/scratch.petrinet`;
const gammaPath = `${FIXTURE_DIR}/gamma.petrinet`;

const ORIGINAL_SCRATCH = `net scratch "Mutable scratch net"

$tok: Tok {}
@consume: (start) -Tok-> [go]
@produce: [go] -Tok-> (finish)
marking initial (start) <- $tok
`;
const AUTOSAVE_SCRATCH = `net scratch "Edited through the editor"

$tok: Tok {}
@consume: (start) -Tok-> [go]
@produce: [go] -Tok-> (finish)
marking initial (start) <- $tok
`;
const EXTERNAL_SCRATCH = `net scratch "Edited on disk externally"

$tok: Tok {}
@consume: (start) -Tok-> [go]
@produce: [go] -Tok-> (finish)
marking initial (start) <- $tok
`;
const GAMMA_SOURCE = `net gamma "Freshly created net"

$bit: Bit {}
@consume: (in_place) -Bit-> [flip]
@produce: [flip] -Bit-> (out_place)
marking initial (in_place) <- $bit
`;

const SORTED_FILES = [
  "alpha.petrinet",
  "nested/beta.petrinet",
  "pulse_sink.petrinet",
  "pulse_source.petrinet",
  "scratch.petrinet",
  "wired_pulse.petrinet",
];

const selectAll = process.platform === "darwin" ? "Meta+A" : "Control+A";
const copy = process.platform === "darwin" ? "Meta+C" : "Control+C";
const paste = process.platform === "darwin" ? "Meta+V" : "Control+V";

async function replaceEditorSource(page: Page, source: string): Promise<void> {
  const editor = page.locator(".monaco-editor").first();
  await editor.click();
  await page.keyboard.press(selectAll);
  await page.evaluate((text) => navigator.clipboard.writeText(text), source);
  await page.keyboard.press(paste);
}

async function readEditorSource(page: Page): Promise<string> {
  const editor = page.locator(".monaco-editor").first();
  await editor.click();
  await page.keyboard.press(selectAll);
  await page.keyboard.press(copy);
  return page.evaluate(() => navigator.clipboard.readText());
}

function fileEntries(page: Page) {
  return page.locator(".workspace-file-entry");
}

async function openFile(page: Page, path: string): Promise<void> {
  await fileEntries(page).filter({ hasText: path }).first().click();
}

// The workspace notice and the main simulator status both use role="status";
// the main status is the `.status-live` paragraph and the notice is
// `.workspace-notice`, so tests target the classes to stay unambiguous.
const mainStatus = (page: Page) => page.locator(".status-live");
const workspaceNotice = (page: Page) => page.locator(".workspace-notice");

test.afterEach(async () => {
  // Restore the mutable fixture surface so the checked-in tree stays clean and
  // every test starts from the same file set.
  await writeFile(scratchPath, ORIGINAL_SCRATCH);
  await rm(gammaPath, { force: true });
});

test("lists workspace files flat and sorted, auto-opening the first", async ({ page }) => {
  // given: the workspace-mode simulator
  await page.goto("/");
  await expect(page.getByRole("heading", { name: "Files", exact: true })).toBeVisible();

  // then: every .petrinet file (including the nested one) appears once, flat,
  // sorted by codepoint order with subdirectory path prefixes
  await expect(fileEntries(page)).toHaveText(SORTED_FILES);

  // and: the first file (codepoint order) is auto-opened into the editor
  await expect(fileEntries(page).first()).toHaveAttribute("aria-current", "true");
  await expect.poll(() => readEditorSource(page)).toContain('net alpha "Standalone alpha net"');
  await expect(mainStatus(page)).toHaveText(/Revision \d+ is ready\./u);
});

test("simulates a merged composition when the composition file is selected", async ({ page }) => {
  // given: the workspace-mode simulator with the first file auto-opened
  await page.goto("/");
  await expect(fileEntries(page)).toHaveText(SORTED_FILES);
  const layoutResponse = page.waitForResponse((response) => (
    response.url().endsWith("/api/layout") && response.request().method() === "POST"
  ));

  // when: the composition file is opened
  await openFile(page, "wired_pulse.petrinet");

  // then: the merged net installs and simulates instead of being rejected
  await expect(mainStatus(page)).toHaveText(/Revision \d+ is ready\./u);
  await expect(
    page.getByText("Composition simulation is not supported in the browser simulator."),
  ).toHaveCount(0);
  expect((await layoutResponse).status()).toBe(200);

  // and: the fused structure is on the canvas (the source-side seed place with
  // its initial token, and the alias-qualified emit transition)
  await expect(page.getByRole("button", { name: "Place source.seed, 1 token" })).toBeVisible();
  await expect(page.getByRole("button", {
    name: "Transition source.emit, enabled. Activate to fire",
  })).toBeVisible();
});

test("autosaves the open file to disk after the debounce", async ({ page }) => {
  // given: the mutable scratch file is open
  await page.goto("/");
  await expect(fileEntries(page)).toHaveText(SORTED_FILES);
  await openFile(page, "scratch.petrinet");
  await expect.poll(() => readEditorSource(page)).toContain('net scratch "Mutable scratch net"');

  // when: the editor buffer is edited
  await replaceEditorSource(page, AUTOSAVE_SCRATCH);

  // then: after the 500 ms autosave debounce the file on disk holds the edit
  await expect.poll(
    () => readFile(scratchPath, "utf8"),
    { timeout: 10_000 },
  ).toBe(AUTOSAVE_SCRATCH);
});

test("reloads the editor when the open file changes on disk", async ({ page }) => {
  // given: the scratch file is open and unedited
  await page.goto("/");
  await expect(fileEntries(page)).toHaveText(SORTED_FILES);
  await openFile(page, "scratch.petrinet");
  await expect.poll(() => readEditorSource(page)).toContain('net scratch "Mutable scratch net"');

  // when: an external writer changes the file on disk
  await writeFile(scratchPath, EXTERNAL_SCRATCH);

  // then: the editor picks up the external content
  await expect.poll(() => readEditorSource(page), { timeout: 10_000 }).toBe(EXTERNAL_SCRATCH);
});

test("reflects external file creation and deletion in the list", async ({ page }) => {
  // given: the initial file set
  await page.goto("/");
  await expect(fileEntries(page)).toHaveText(SORTED_FILES);

  // when: a new file appears on disk
  await writeFile(gammaPath, GAMMA_SOURCE);

  // then: the list gains it, still sorted
  await expect(fileEntries(page)).toHaveText([
    "alpha.petrinet",
    "gamma.petrinet",
    "nested/beta.petrinet",
    "pulse_sink.petrinet",
    "pulse_source.petrinet",
    "scratch.petrinet",
    "wired_pulse.petrinet",
  ]);

  // when: it is deleted again
  await rm(gammaPath, { force: true });

  // then: the list drops it
  await expect(fileEntries(page)).toHaveText(SORTED_FILES);
});

test("shows a notice and keeps the buffer when the open file is deleted", async ({ page }) => {
  // given: the scratch file is open
  await page.goto("/");
  await expect(fileEntries(page)).toHaveText(SORTED_FILES);
  await openFile(page, "scratch.petrinet");
  await expect.poll(() => readEditorSource(page)).toContain('net scratch "Mutable scratch net"');

  // when: the open file is deleted on disk
  await rm(scratchPath, { force: true });

  // then: the list drops it, a deletion notice appears, and the buffer stays
  await expect(fileEntries(page)).toHaveText([
    "alpha.petrinet",
    "nested/beta.petrinet",
    "pulse_sink.petrinet",
    "pulse_source.petrinet",
    "wired_pulse.petrinet",
  ]);
  await expect(workspaceNotice(page)).toContainText("was deleted on disk");
  await expect(fileEntries(page).filter({ hasText: "scratch.petrinet" })).toHaveCount(0);
  await expect.poll(() => readEditorSource(page)).toContain('net scratch "Mutable scratch net"');
});
