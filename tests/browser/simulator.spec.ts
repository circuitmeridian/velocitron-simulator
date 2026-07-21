import { readFile } from "node:fs/promises";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { expect, test as base, type Locator, type Page } from "@playwright/test";

const VALID_SOURCE = `net browser_journey
$job: Job {"id":"job-初"}
$gate: Flag {"ready":true}
@consume: (input) -Job-> [move]
@read: (gate) -Flag->? [move]
@inhibit: (blocker) -Block->0 [move]
@loop: [move] -Job-> (input)
@produce: [move] -Done-> (output)
@loop data {"id":"next"}
@produce data {"result":"✓"}
[move] handler "authored-move"
[move] guard "permit"
@read predicate handler "gate-open"
[idle]
marking initial (input) <- $job
marking initial (gate) <- $gate
marking queued (input) <- 2 * $job
marking queued (gate) <- $gate
view default position (input) at {"x": 40, "y": 80}
view default position (gate) at {"x": 40, "y": 200}
view default position (blocker) at {"x": 40, "y": 320}
view default position [move] at {"x": 220, "y": 160}
view default position [idle] at {"x": 220, "y": 320}
view default position (output) at {"x": 400, "y": 160}
view lexical position (input) at {"x": 40, "y": 80}
`;

const COMPOSITION_SOURCE = `composition combo
use "child.petrinet" as child
`;
const AUTOMATIC_LAYOUT_SOURCE = `net coin_deposit
$coin: Coin {"value":1}
@consume: (coin_slot) -Coin-> [deposit_coin]
@produce: [deposit_coin] -Receipt-> (receipt)
@produce data {"accepted":true}
marking initial (coin_slot) <- $coin
`;
const COLOR_ONLY_TOOLTIP_SOURCE = `net color_only_tooltip
$packet: packet {}
(storage) -packet-> [vend_packet]
marking initial (storage) <- 5 * $packet
`;

const SIMPLIFIED_DIAGRAM_SOURCE = `net simplified_diagram
$job: Job {"id":"job-初"}
$gate: Flag {"ready":true}
@consume: (input) -Job-> [move]
@read: (gate) -Flag->? [move]
@inhibit: (blocker) -Block->0 [move]
@produce: [move] -Done-> (output)
@produce data {"result":"✓"}
@blocked: (empty) -Job-> [idle]
marking initial (input) <- $job
marking initial (gate) <- $gate
`;
const selectAll = process.platform === "darwin" ? "Meta+A" : "Control+A";
const documentStart = process.platform === "darwin" ? "Meta+ArrowUp" : "Control+Home";
const MUSEUM_LOAN_SOURCE_URL = new URL(
  "./fixtures/museum-loan/museum-loan.petrinet",
  import.meta.url,
);
const copy = process.platform === "darwin" ? "Meta+C" : "Control+C";
const paste = process.platform === "darwin" ? "Meta+V" : "Control+V";
const MCP_TEST_TOKEN = process.env.VELOCITRON_MCP_TOKEN ??
  "0123456789abcdef0123456789abcdef";

function structuredToolContent(result: unknown): Record<string, unknown> {
  if (
    typeof result !== "object" || result === null ||
    !("structuredContent" in result) ||
    typeof result.structuredContent !== "object" ||
    result.structuredContent === null
  ) {
    throw new TypeError("Expected structured MCP tool content.");
  }
  return result.structuredContent as Record<string, unknown>;
}

type BrowserFailures = {
  readonly console: string[];
  readonly page: string[];
};

const test = base.extend<{ browserFailures: BrowserFailures }>({
  browserFailures: [async ({ page }, use) => {
    const failures: BrowserFailures = { console: [], page: [] };
    page.on("console", (message) => {
      if (message.type() === "error") {
        failures.console.push(message.text());
      }
    });
    page.on("pageerror", (error) => failures.page.push(error.stack ?? error.message));

    await use(failures);

    expect(failures.page, "uncaught browser page errors").toEqual([]);
    expect(failures.console, "browser console errors").toEqual([]);
  }, { auto: true }],
});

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

async function openValidSimulator(page: Page): Promise<void> {
  const response = await page.goto("/");
  expect(response?.headers()["referrer-policy"]).toBe("no-referrer");
  await expect(page.locator(".monaco-editor").first()).toBeVisible();
  await replaceEditorSource(page, VALID_SOURCE);
  await expect(page.getByRole("status")).toHaveText("Revision 1 is ready.");
}

async function expectNoOuterOverflow(page: Page): Promise<void> {
  await expect.poll(() => page.evaluate(() => ({
    bodyHorizontal: document.body.scrollWidth - window.innerWidth,
    bodyVertical: document.body.scrollHeight - window.innerHeight,
    documentHorizontal: document.documentElement.scrollWidth - window.innerWidth,
    documentVertical: document.documentElement.scrollHeight - window.innerHeight,
  }))).toEqual({
    bodyHorizontal: 0,
    bodyVertical: 0,
    documentHorizontal: 0,
    documentVertical: 0,
  });
}

async function expectContainedWithinViewport(page: Page, locator: Locator): Promise<void> {
  await expect(locator).toBeVisible();
  await expect.poll(() => locator.evaluate((element) => {
    const bounds = element.getBoundingClientRect();
    return bounds.width > 0 &&
      bounds.height > 0 &&
      bounds.left >= 0 &&
      bounds.top >= 0 &&
      bounds.right <= window.innerWidth &&
      bounds.bottom <= window.innerHeight;
  })).toBe(true);
}
async function expectAnchoredTooltip(node: Locator, tooltip: Locator): Promise<void> {
  await expect(tooltip).toBeVisible();
  const tooltipId = await tooltip.getAttribute("id");
  expect(tooltipId).not.toBeNull();
  await expect(node).toHaveAttribute("aria-describedby", tooltipId!);
  await expect(tooltip).toHaveClass(/react-flow__node-toolbar/u);
}


test("reads and replaces the open editor through MCP", async ({ page }) => {
  // given: one live simulator page and an authenticated Streamable HTTP client
  await page.goto("/");
  await expect(page.locator(".monaco-editor").first()).toBeVisible();
  await expect(page.getByText("Source control: connected")).toBeVisible();
  const client = new Client({ name: "browser-mcp-journey", version: "1.0.0" });
  const transport = new StreamableHTTPClientTransport(
    new URL("http://127.0.0.1:4173/mcp"),
    {
      requestInit: {
        headers: { Authorization: `Bearer ${MCP_TEST_TOKEN}` },
      },
    },
  );
  await client.connect(transport);

  try {
    let sessionId = "";
    await expect.poll(async () => {
      const listed = structuredToolContent(await client.callTool({
        name: "list_simulator_sessions",
        arguments: {},
      }));
      const sessions = listed.sessions as readonly {
        readonly version?: { readonly sessionId?: unknown };
      }[];
      const candidate = sessions[0]?.version?.sessionId;
      sessionId = typeof candidate === "string" ? candidate : "";
      return sessions.length;
    }).toBe(1);
    const read = structuredToolContent(await client.callTool({
      name: "read_petrinet_source",
      arguments: { sessionId },
    }));

    // when: MCP replaces the complete exact source against the version it read
    const replaced = await client.callTool({
      name: "replace_petrinet_source",
      arguments: {
        sessionId,
        expectedVersion: read.version,
        source: VALID_SOURCE,
      },
    });

    // then: the browser installs one new revision and MCP reports the applied result
    expect(replaced.isError).not.toBe(true);
    expect(structuredToolContent(replaced)).toMatchObject({
      status: "applied",
      source: VALID_SOURCE,
      version: { revision: 1 },
    });
    await expect(page.getByRole("status")).toHaveText("Revision 1 is ready.");
    await expect.poll(() => readEditorSource(page)).toBe(VALID_SOURCE);

    // and: reusing the old optimistic version is rejected without overwriting
    const stale = await client.callTool({
      name: "replace_petrinet_source",
      arguments: {
        sessionId,
        expectedVersion: read.version,
        source: "net stale {}",
      },
    });
    expect(stale.isError).toBe(true);
    await expect.poll(() => readEditorSource(page)).toBe(VALID_SOURCE);
  } finally {
    await client.close();
  }
});

test("keeps typing spaces into the editor after the canvas mounts", async ({ page }) => {
  // given: a compiled net so the React Flow canvas is mounted alongside the editor
  await page.goto("/");
  await expect(page.locator(".monaco-editor").first()).toBeVisible();
  await replaceEditorSource(page, "(a) -> [b]");
  await expect(page.getByRole("status")).toHaveText("Revision 1 is ready.");

  // when: the user keeps typing a space-separated continuation at the end of the source
  await page.keyboard.press("End");
  await page.keyboard.type(" -> (c)", { delay: 30 });

  // then: every typed space reaches the editor instead of being captured by canvas panning
  await expect.poll(() => readEditorSource(page)).toBe("(a) -> [b] -> (c)");
});

test("renders, lays out, inspects, and structurally fires a standalone net", async ({ page }) => {
  await openValidSimulator(page);

  const controls = page.getByRole("navigation", { name: "Simulation controls" });
  await expect(controls.getByRole("combobox", { name: "View" })).toHaveValue("default");
  await expect(controls.getByRole("combobox", { name: "Marking" })).toHaveValue("initial");
  await expect(controls.getByRole("option", { name: "queued" })).toHaveCount(1);

  for (const name of [
    "consume arc input → move: consume Job",
    "read arc gate → move: read Flag if gate-open()",
    "inhibit arc blocker → move: inhibit Block",
    "produce arc move → output: produce Done",
  ]) {
    await expect(page.getByRole("button", { name })).toBeVisible();
  }

  for (const warning of [
    "Structural simulation assigned deterministic behavior to handlerless transitions.",
    "Structural simulation replaced authored transition behavior with deterministic produce-template output.",
    "Structural simulation treats named transition guards as true.",
    "Structural simulation treats named arc predicates as true.",
  ]) {
    await expect(page.getByText(warning)).toBeVisible();
  }

  const input = page.getByRole("button", { name: "Place input, 1 token" });
  await expect(input.locator(".canvas-node-annotation")).toHaveText("⟨Job⟩");
  await input.focus();
  const inputTooltip = page.getByRole("tooltip").filter({ hasText: "place: input" });
  await expectAnchoredTooltip(input, inputTooltip);
  await expect(inputTooltip).toContainText('"id": "job-初"');
  await expect(page.getByRole("button", { name: "Clear" })).toHaveCount(0);
  const transition = page.getByRole("button", {
    name: "Transition move, enabled. Activate to fire",
  });
  await expect(transition.locator(".canvas-node-annotation")).toHaveText("authored-move()");
  await expect(transition).toHaveAttribute("aria-disabled", "false");
  await transition.click();
  await expect(page.getByRole("button", { name: "Completed fire 1" })).toHaveAttribute(
    "aria-current",
    "step",
  );
  const output = page.getByRole("button", { name: "Place output, 1 token" });
  await output.focus();
  const outputTooltip = page.getByRole("tooltip").filter({ hasText: "place: output" });
  await expectAnchoredTooltip(output, outputTooltip);
  await expect(outputTooltip).toContainText('"result": "✓"');

  await transition.focus();
  await transition.press("Enter");
  await expect(page.getByRole("button", { name: "Completed fire 2" })).toHaveAttribute(
    "aria-current",
    "step",
  );
  await page.getByRole("button", { name: "Root marking" }).click();
  await expect(page.getByText("Firing from this point will replace future history.")).toBeVisible();
  await transition.focus();
  await transition.press("Space");
  await expect(page.getByRole("button", { name: "Completed fire 1" })).toHaveAttribute(
    "aria-current",
    "step",
  );
  await expect(page.getByRole("button", { name: "Completed fire 2" })).toHaveCount(0);
  await expect(controls.getByRole("button", { name: "Forward" })).toHaveAttribute(
    "aria-disabled",
    "true",
  );

  await controls.getByRole("combobox", { name: "Marking" }).selectOption("queued");
  await expect(page.getByRole("button", { name: "Place input, 2 tokens" })).toBeVisible();
  await controls.getByRole("button", { name: "Fire selected transition" }).click();
  await expect(page.getByRole("button", { name: "Place output, 1 token" })).toBeVisible();
  await controls.getByRole("button", { name: "Reset marking" }).click();
  await expect(page.getByRole("button", { name: "Place output, 0 tokens" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Root marking" })).toHaveAttribute(
    "aria-current",
    "step",
  );
  await controls.getByRole("combobox", { name: "Marking" }).selectOption("initial");
  await expect(page.getByRole("button", { name: "Place input, 1 token" })).toBeVisible();

  const layoutResponse = page.waitForResponse((response) => (
    response.url().endsWith("/api/layout") && response.request().method() === "POST"
  ));
  await controls.getByRole("combobox", { name: "View" }).selectOption("lexical");
  expect((await layoutResponse).status()).toBe(200);
  await expect(page.getByText(
    "The selected authored view is incomplete; showing a whole-net automatic layout without mixing authored positions.",
  )).toBeVisible();
  await expect(page.getByRole("button", { name: "Place blocker, 0 tokens" })).toBeVisible();
  await controls.getByRole("combobox", { name: "View" }).selectOption("default");
  await expect(page.getByText(/whole-net automatic layout/)).toHaveCount(0);
});

test("keeps tooltip details independent from the resizable lower inspector", async ({ page }) => {
  await page.setViewportSize({ width: 1_440, height: 900 });
  const layoutResponse = page.waitForResponse((response) => (
    response.url().endsWith("/api/layout") && response.request().method() === "POST"
  ));
  const response = await page.goto("/");
  expect(response?.headers()["referrer-policy"]).toBe("no-referrer");
  await expect(page.locator(".monaco-editor").first()).toBeVisible();
  await replaceEditorSource(page, AUTOMATIC_LAYOUT_SOURCE);
  await expect(page.getByRole("status")).toHaveText("Revision 1 is ready.");
  expect((await layoutResponse).status()).toBe(200);

  const inspector = page.locator("#canvas-inspector");
  const inspectorTop = async (): Promise<number> => {
    await expect(inspector).toBeVisible();
    return inspector.evaluate((element) => element.getBoundingClientRect().top);
  };
  const boundaryTolerance = 1;
  const input = page.getByRole("button", { name: "Place coin_slot, 1 token" });
  const transition = page.getByRole("button", {
    name: "Transition deposit_coin, enabled. Activate to fire",
  });

  await page.mouse.move(0, 0);
  const restingTop = await inspectorTop();
  await input.hover();
  const inputTooltip = page.getByRole("tooltip").filter({ hasText: "place: coin_slot" });
  await expectAnchoredTooltip(input, inputTooltip);
  await expect(inputTooltip).toContainText("1 token");
  await expect(inputTooltip).toContainText("Coin × 1");
  await expect(inputTooltip).toContainText('"value": 1');
  expect(Math.abs((await inspectorTop()) - restingTop)).toBeLessThan(boundaryTolerance);
  const canvasBounds = await page.locator(".canvas-host").boundingBox();
  const tooltipBounds = await inputTooltip.boundingBox();
  expect(canvasBounds).not.toBeNull();
  expect(tooltipBounds).not.toBeNull();
  expect(tooltipBounds!.x).toBeGreaterThanOrEqual(canvasBounds!.x);
  expect(tooltipBounds!.y).toBeGreaterThanOrEqual(canvasBounds!.y);
  expect(tooltipBounds!.x + tooltipBounds!.width).toBeLessThanOrEqual(
    canvasBounds!.x + canvasBounds!.width,
  );
  expect(tooltipBounds!.y + tooltipBounds!.height).toBeLessThanOrEqual(
    canvasBounds!.y + canvasBounds!.height,
  );

  await page.mouse.move(0, 0);
  await transition.hover();
  await expect(page.locator('.canvas-node-transition [role="tooltip"]')).toHaveCount(0);
  await expect(page.getByRole("tooltip")).toHaveCount(0);
  await transition.focus();
  await expect(page.getByRole("tooltip")).toHaveCount(0);
  expect(await transition.getAttribute("aria-describedby")).toBeNull();

  await expect(inspector.locator(".selected-details")).toHaveCount(0);
  await expect(inspector.getByRole("button", { name: "Clear" })).toHaveCount(0);
  for (
    const heading of ["Places", "Transitions", "Arcs", "Current marking", "Enabled transitions"]
  ) {
    await expect(inspector.getByRole("heading", { name: heading, exact: true })).toBeVisible();
  }

  const separator = page.getByRole("separator", { name: "Resize lower inspector" });
  await expect(separator).toHaveAttribute("aria-controls", "canvas-inspector");
  await expect(separator).toHaveAttribute("aria-orientation", "horizontal");
  const initialValue = Number(await separator.getAttribute("aria-valuenow"));
  expect(initialValue).toBe(30);
  await separator.focus();
  await separator.press("ArrowUp");
  await expect(separator).toHaveAttribute("aria-valuenow", String(initialValue + 2));
  const resizedTop = await inspectorTop();
  expect(resizedTop).toBeLessThan(restingTop);

  await page.mouse.move(0, 0);
  await input.hover();
  await expect(inputTooltip).toBeVisible();
  expect(Math.abs((await inspectorTop()) - resizedTop)).toBeLessThan(boundaryTolerance);

  await transition.focus();
  const controls = page.getByRole("navigation", { name: "Simulation controls" });
  await controls.getByRole("button", { name: "Fire selected transition" }).click();
  await expect(page.getByRole("button", { name: "Completed fire 1" })).toHaveAttribute(
    "aria-current",
    "step",
  );
});

test("omits color-only tokens from place tooltip JSON", async ({ page }) => {
  // given
  const layoutResponse = page.waitForResponse((response) => (
    response.url().endsWith("/api/layout") && response.request().method() === "POST"
  ));
  const response = await page.goto("/");
  expect(response?.headers()["referrer-policy"]).toBe("no-referrer");
  await expect(page.locator(".monaco-editor").first()).toBeVisible();
  await replaceEditorSource(page, COLOR_ONLY_TOOLTIP_SOURCE);
  await expect(page.getByRole("status")).toHaveText("Revision 1 is ready.");
  expect((await layoutResponse).status()).toBe(200);

  // when
  const storage = page.getByRole("button", { name: "Place storage, 5 tokens" });
  await storage.hover();

  // then
  const tooltip = page.getByRole("tooltip").filter({ hasText: "place: storage" });
  await expectAnchoredTooltip(storage, tooltip);
  await expect(tooltip).toContainText("packet × 5");
  await expect(tooltip.getByText("5 tokens", { exact: true })).toHaveCount(0);
  await expect(tooltip.getByLabel("Token JSON for storage")).toHaveCount(0);
});

test("simplifies automatic-layout diagram semantics without losing interaction", async ({ page }) => {
  const layoutResponse = page.waitForResponse((response) => (
    response.url().endsWith("/api/layout") && response.request().method() === "POST"
  ));
  const response = await page.goto("/");
  expect(response?.headers()["referrer-policy"]).toBe("no-referrer");
  await expect(page.locator(".monaco-editor").first()).toBeVisible();
  await replaceEditorSource(page, SIMPLIFIED_DIAGRAM_SOURCE);
  await expect(page.getByRole("status")).toHaveText("Revision 1 is ready.");
  expect((await layoutResponse).status()).toBe(200);

  const consumePaths = page.locator("path.canvas-arc-consume");
  const producePath = page.locator("path.canvas-arc-produce");
  await expect(consumePaths).toHaveCount(2);
  await expect(producePath).toHaveCount(1);
  for (const path of [consumePaths.first(), consumePaths.nth(1), producePath]) {
    await expect(path).toHaveAttribute("d", /^M.+L/u);
    await expect(path).toHaveAttribute("marker-end", /url\(/u);
  }
  await expect(page.locator("button.arc-mode-consume")).toHaveText(["Job", "Job"]);
  await expect(page.locator("button.arc-mode-produce")).toHaveText("Done");
  await expect(page.locator("button.arc-mode-read")).toHaveText("read Flag");
  await expect(page.locator("button.arc-mode-inhibit")).toHaveText("no Block");
  await expect(
    page.getByRole("button", { name: "Place input, 1 token" }).locator(".canvas-token-count"),
  ).toHaveText("1");
  for (const place of ["blocker", "empty", "output"]) {
    await expect(
      page.getByRole("button", { name: `Place ${place}, 0 tokens` })
        .locator(".canvas-token-count"),
    ).toHaveCount(0);
  }

  const enabledTransition = page.getByRole("button", {
    name: "Transition move, enabled. Activate to fire",
  });
  const disabledTransition = page.getByRole("button", {
    name: "Transition idle, disabled",
  });
  await expect(enabledTransition.locator(".canvas-node-label")).toHaveText("move");
  await expect(enabledTransition.locator(".canvas-transition-state")).toHaveCount(0);
  await expect(enabledTransition).toHaveText("move");
  await expect(disabledTransition.locator(".canvas-node-label")).toHaveText("idle");
  await expect(disabledTransition.locator(".canvas-transition-state")).toHaveCount(0);
  await expect(disabledTransition).toHaveText("idle");

  const enabledColors = await enabledTransition.evaluate((element) => {
    const style = getComputedStyle(element);
    return {
      background: style.backgroundColor,
      border: style.borderColor,
      text: style.color,
    };
  });
  expect(enabledColors).toEqual({
    background: "rgb(217, 239, 255)",
    border: "rgb(43, 120, 184)",
    text: "rgb(23, 76, 114)",
  });
  const disabledColors = await disabledTransition.evaluate((element) => {
    const style = getComputedStyle(element);
    return {
      background: style.backgroundColor,
      border: style.borderColor,
      text: style.color,
    };
  });
  expect(disabledColors.background).not.toBe(enabledColors.background);
  expect(disabledColors.border).not.toBe(enabledColors.border);
  expect(disabledColors.text).not.toBe(enabledColors.text);

  await page.mouse.move(0, 0);
  await enabledTransition.hover();
  await expect(page.locator('.canvas-node-transition [role="tooltip"]')).toHaveCount(0);
  await expect(page.getByRole("tooltip")).toHaveCount(0);
  await enabledTransition.focus();
  await expect(page.getByRole("tooltip")).toHaveCount(0);
  expect(await enabledTransition.getAttribute("aria-describedby")).toBeNull();

  const input = page.getByRole("button", { name: "Place input, 1 token" });
  await input.hover();
  const inputTooltip = page.getByRole("tooltip").filter({ hasText: "place: input" });
  await expectAnchoredTooltip(input, inputTooltip);
  await expect(inputTooltip.getByLabel("Token JSON for input")).toContainText('"id": "job-初"');

  await page.mouse.move(0, 0);
  await enabledTransition.focus();
  const controls = page.getByRole("navigation", { name: "Simulation controls" });
  await controls.getByRole("button", { name: "Fire selected transition" }).click();
  await expect(page.getByRole("button", { name: "Completed fire 1" })).toHaveAttribute(
    "aria-current",
    "step",
  );
});


test("keeps automatic-layout node labels and token rows unclipped", async ({ page }) => {
  const layoutResponse = page.waitForResponse((response) => (
    response.url().endsWith("/api/layout") && response.request().method() === "POST"
  ));
  const response = await page.goto("/");
  expect(response?.headers()["referrer-policy"]).toBe("no-referrer");
  await expect(page.locator(".monaco-editor").first()).toBeVisible();
  await replaceEditorSource(page, AUTOMATIC_LAYOUT_SOURCE);
  await expect(page.getByRole("status")).toHaveText("Revision 1 is ready.");
  expect((await layoutResponse).status()).toBe(200);
  await expect(page.locator(".canvas-node")).toHaveCount(3);

  const measurements = await page.locator(
    ".canvas-node-label, .canvas-node-annotation, .canvas-token-count",
  ).evaluateAll((elements) => elements.map((element) => {
    const htmlElement = element as HTMLElement;
    return {
      clientHeight: htmlElement.clientHeight,
      element: Array.from(htmlElement.classList).find((name) => name.startsWith("canvas-")) ?? "",
      node: htmlElement.closest("button")?.getAttribute("aria-label") ?? "unknown node",
      scrollHeight: htmlElement.scrollHeight,
      text: htmlElement.textContent?.trim() ?? "",
    };
  }));

  expect(measurements).toHaveLength(6);
  for (const measurement of measurements) {
    expect(
      measurement.clientHeight,
      `${measurement.node}: .${measurement.element} "${measurement.text}" is vertically clipped`,
    ).toBeGreaterThanOrEqual(measurement.scrollHeight);
  }
});

test("retains stale output through exact non-ASCII diagnostics, recovers, and reloads a copied link", async ({ page }) => {
  await openValidSimulator(page);
  const controls = page.getByRole("navigation", { name: "Simulation controls" });

  await replaceEditorSource(page, `${VALID_SOURCE}ø\n`);
  await expect(page.getByRole("status")).toContainText("Showing last valid revision 1.");
  await expect(page.getByText("Last valid revision 1", { exact: true })).toBeVisible();
  const diagnostic = page.getByRole("button", { name: /Go to PN\d+:/ }).first();
  await expect(diagnostic).toContainText("ø");
  await expect(controls.getByRole("combobox", { name: "Marking" })).toBeDisabled();
  await expect(controls.getByRole("button", { name: "Reset marking" })).toHaveAttribute(
    "aria-disabled",
    "true",
  );
  await expect(page.getByRole("button", {
    name: "Transition move, enabled",
    exact: true,
  })).toHaveAttribute("aria-disabled", "true");

  const sourceLine = page.locator(".view-lines .view-line").filter({ hasText: "ø" });
  await expect(sourceLine).toHaveText("ø");
  const sourceTop = await sourceLine.evaluate((element) => (element as HTMLElement).style.top);
  const marker = page.locator(".view-overlays .squiggly-error");
  await expect(marker).toHaveCount(1);
  const markerTop = await marker.evaluate((element) => element.parentElement?.style.top ?? "");
  expect(markerTop).toBe(sourceTop);
  const markerWidth = await marker.evaluate((element) => element.getBoundingClientRect().width);
  expect(markerWidth).toBeGreaterThan(0);
  expect(markerWidth).toBeLessThan(20);

  await replaceEditorSource(page, VALID_SOURCE);
  await expect(page.getByRole("status")).toHaveText("Revision 3 is ready.");
  await expect(page.getByText("No compiler diagnostics for this revision.")).toBeVisible();
  await expect(page.getByRole("button", {
    name: "Transition move, enabled. Activate to fire",
  })).toHaveAttribute("aria-disabled", "false");

  await replaceEditorSource(page, COMPOSITION_SOURCE);
  await expect(page.getByRole("status")).toContainText(
    "Composition simulation is not supported in the browser simulator.",
  );
  await expect(page.getByText("No compiler diagnostics for this revision.")).toBeVisible();
  await expect(controls.getByRole("button", { name: "Reset marking" })).toHaveAttribute(
    "aria-disabled",
    "true",
  );

  await replaceEditorSource(page, VALID_SOURCE);
  await expect(page.getByRole("status")).toHaveText("Revision 5 is ready.");
  await page.getByRole("button", { name: "Copy link" }).click();
  await expect(page.getByText("Link copied.")).toBeVisible();
  const copiedUrl = await page.evaluate(() => navigator.clipboard.readText());
  expect(copiedUrl).toBe(page.url());
  expect(new URL(copiedUrl).hash).toMatch(/^#petrinet=/u);

  await page.reload();
  await expect(page.getByRole("status")).toHaveText("Revision 0 is ready.");
  expect(await readEditorSource(page)).toBe(VALID_SOURCE);
  const input = page.getByRole("button", { name: "Place input, 1 token" });
  await input.focus();
  const inputTooltip = page.getByRole("tooltip").filter({ hasText: "place: input" });
  await expectAnchoredTooltip(input, inputTooltip);
  await expect(inputTooltip).toContainText("job-初");
});

test("keeps the production shell within desktop and narrow viewports", async ({ page }) => {
  // given
  const museumLoanSource = await readFile(MUSEUM_LOAN_SOURCE_URL, "utf8");
  await page.setViewportSize({ width: 1_440, height: 900 });
  const layoutResponse = page.waitForResponse((response) => (
    response.url().endsWith("/api/layout") && response.request().method() === "POST"
  ));
  const response = await page.goto("/");
  expect(response?.headers()["referrer-policy"]).toBe("no-referrer");
  await expect(page.locator(".monaco-editor").first()).toBeVisible();

  // when
  await replaceEditorSource(page, museumLoanSource);

  // then
  await expect(page.getByRole("status")).toHaveText("Revision 1 is ready.");
  expect((await layoutResponse).status()).toBe(200);
  const sourceSeparator = page.getByRole("separator", { name: "Resize source editor" });
  const inspectorSeparator = page.getByRole("separator", { name: "Resize lower inspector" });
  const sourceRegion = page.getByRole("region", { name: "Source and diagnostics" });
  const canvasHost = page.getByRole("region", { name: "Read-only Petri net canvas" });
  const lowerInspector = page.locator("#canvas-inspector");
  await expect(sourceSeparator).toHaveAttribute("aria-orientation", "vertical");
  await expect(inspectorSeparator).toHaveAttribute("aria-orientation", "horizontal");
  await expectNoOuterOverflow(page);
  await expectContainedWithinViewport(page, canvasHost);
  await expectContainedWithinViewport(page, lowerInspector);

  // when
  const monacoScroller = page.locator(
    ".monaco-editor .monaco-scrollable-element.editor-scrollable",
  );
  const monacoLines = page.locator(".monaco-editor .lines-content");
  await expect.poll(() => monacoScroller.evaluate(
    (element) => element.scrollHeight > element.clientHeight,
  )).toBe(true);
  await page.locator(".monaco-editor").first().click();
  await page.keyboard.press(documentStart);
  const initialLinesTop = await monacoLines.evaluate(
    (element) => element.getBoundingClientRect().top,
  );
  await monacoScroller.hover();
  await page.mouse.wheel(0, 600);

  // then
  await expect.poll(() => monacoLines.evaluate(
    (element) => element.getBoundingClientRect().top,
  )).toBeLessThan(initialLinesTop);
  expect(await page.evaluate(() => ({
    body: document.body.scrollTop,
    document: document.documentElement.scrollTop,
    window: window.scrollY,
  }))).toEqual({ body: 0, document: 0, window: 0 });
  await expectNoOuterOverflow(page);

  // when
  await page.setViewportSize({ width: 390, height: 844 });

  // then
  await expect(sourceSeparator).toHaveAttribute("aria-orientation", "horizontal");
  await expect(inspectorSeparator).toHaveAttribute("aria-orientation", "horizontal");
  await expectNoOuterOverflow(page);
  await expectContainedWithinViewport(page, sourceRegion);
  await expectContainedWithinViewport(page, page.locator(".monaco-editor").first());
  await expectContainedWithinViewport(page, canvasHost);
  await expectContainedWithinViewport(page, lowerInspector);
});
