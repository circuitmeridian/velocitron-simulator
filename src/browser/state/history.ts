import type {
  HistorySnapshot,
  SimulationHistory,
} from "./types.js";

export function createHistory<Marking, FiringRecord>(
  marking: Marking,
  enabledTransitions: readonly string[],
): SimulationHistory<Marking, FiringRecord> {
  return {
    snapshots: [{ marking, enabledTransitions, firing: null }],
    cursor: 0,
  };
}

export function moveHistoryCursor<Marking, FiringRecord>(
  history: SimulationHistory<Marking, FiringRecord>,
  cursor: number,
): SimulationHistory<Marking, FiringRecord> {
  if (
    !Number.isSafeInteger(cursor) ||
    cursor < 0 ||
    cursor >= history.snapshots.length ||
    cursor === history.cursor
  ) {
    return history;
  }
  return { ...history, cursor };
}

export function rewindHistory<Marking, FiringRecord>(
  history: SimulationHistory<Marking, FiringRecord>,
): SimulationHistory<Marking, FiringRecord> {
  return moveHistoryCursor(history, history.cursor - 1);
}

export function forwardHistory<Marking, FiringRecord>(
  history: SimulationHistory<Marking, FiringRecord>,
): SimulationHistory<Marking, FiringRecord> {
  return moveHistoryCursor(history, history.cursor + 1);
}

/** Appends after the cursor and deliberately drops a rewound future. */
export function appendHistoryFork<Marking, FiringRecord>(
  history: SimulationHistory<Marking, FiringRecord>,
  snapshot: HistorySnapshot<Marking, FiringRecord>,
): SimulationHistory<Marking, FiringRecord> {
  const snapshots = [
    ...history.snapshots.slice(0, history.cursor + 1),
    snapshot,
  ];
  return { snapshots, cursor: snapshots.length - 1 };
}

export function historyMarking<Marking, FiringRecord>(
  history: SimulationHistory<Marking, FiringRecord>,
): Marking {
  const snapshot = history.snapshots[history.cursor];
  if (snapshot === undefined) {
    throw new RangeError("Simulation history cursor is outside its snapshots");
  }
  return snapshot.marking;
}
