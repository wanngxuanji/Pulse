import {
  PlanValidationReceiptSchema,
  type EditPlanStep,
  type PlanValidationReceipt,
} from "@pulse/protocol";

const EPSILON = 1e-9;
const FRAME_ALIGN_TOLERANCE_FRAMES = 1e-3;

interface TrackInterval {
  id: string;
  startSec: number;
  endSec: number;
}

interface TrackCut {
  id: string;
  startSec: number;
}

/**
 * Validates edit plan steps against media duration, fps alignment, finite bounds,
 * and same-track overlaps/duplicate cuts.
 */
export function validateEditPlan(
  steps: EditPlanStep[],
  mediaDurationSec: number,
  fps: number,
): PlanValidationReceipt {
  const errors: string[] = [];
  const warnings: string[] = [];

  if (!Number.isFinite(mediaDurationSec) || mediaDurationSec < 0) {
    errors.push("mediaDurationSec must be a non-negative finite number");
  }
  if (!Number.isFinite(fps) || fps <= 0) {
    errors.push("fps must be a positive finite number");
  }

  const seenIds = new Set<string>();
  const intervalsByTrack = new Map<number, TrackInterval[]>();
  const cutsByTrack = new Map<number, TrackCut[]>();

  for (const step of steps) {
    if (!step.id || step.id.trim().length === 0) {
      errors.push("Edit plan step must have a non-empty id");
    } else if (seenIds.has(step.id)) {
      errors.push(`Duplicate edit plan step id '${step.id}'`);
    } else {
      seenIds.add(step.id);
    }

    const startFinite = Number.isFinite(step.startSec);
    if (!startFinite || step.startSec < 0) {
      errors.push(`Step '${step.id}' has invalid startSec (${step.startSec})`);
    } else if (Number.isFinite(mediaDurationSec) && step.startSec > mediaDurationSec + EPSILON) {
      errors.push(
        `Step '${step.id}' startSec (${step.startSec}s) exceeds media duration (${mediaDurationSec}s)`,
      );
    }

    if (step.kind === "trim" && step.endSec === undefined) {
      errors.push(`Step '${step.id}' (trim) requires endSec`);
    }

    if (step.endSec !== undefined) {
      if (!Number.isFinite(step.endSec)) {
        errors.push(`Step '${step.id}' has non-finite endSec`);
      } else {
        if (startFinite && step.endSec <= step.startSec) {
          errors.push(
            `Step '${step.id}' endSec (${step.endSec}s) must be greater than startSec (${step.startSec}s)`,
          );
        }
        if (Number.isFinite(mediaDurationSec) && step.endSec > mediaDurationSec + EPSILON) {
          errors.push(
            `Step '${step.id}' endSec (${step.endSec}s) exceeds media duration (${mediaDurationSec}s)`,
          );
        }
      }
    }

    if (Number.isFinite(fps) && fps > 0) {
      if (startFinite) {
        const framePos = step.startSec * fps;
        if (Math.abs(framePos - Math.round(framePos)) > FRAME_ALIGN_TOLERANCE_FRAMES) {
          warnings.push(
            `Step '${step.id}' startSec (${step.startSec}s) is not aligned to ${fps} fps frame grid`,
          );
        }
      }
      if (step.endSec !== undefined && Number.isFinite(step.endSec)) {
        const framePos = step.endSec * fps;
        if (Math.abs(framePos - Math.round(framePos)) > FRAME_ALIGN_TOLERANCE_FRAMES) {
          warnings.push(
            `Step '${step.id}' endSec (${step.endSec}s) is not aligned to ${fps} fps frame grid`,
          );
        }
      }
    }

    const track = step.trackIndex ?? 0;
    if (
      step.endSec !== undefined &&
      startFinite &&
      Number.isFinite(step.endSec) &&
      step.endSec > step.startSec &&
      (step.kind === "place" || step.kind === "trim" || step.kind === "sfx" || step.kind === "cut")
    ) {
      const list = intervalsByTrack.get(track) ?? [];
      list.push({ id: step.id, startSec: step.startSec, endSec: step.endSec });
      intervalsByTrack.set(track, list);
    } else if (step.kind === "cut" && startFinite) {
      const list = cutsByTrack.get(track) ?? [];
      list.push({ id: step.id, startSec: step.startSec });
      cutsByTrack.set(track, list);
    }
  }

  for (const [track, intervals] of intervalsByTrack.entries()) {
    intervals.sort((a, b) => a.startSec - b.startSec || a.endSec - b.endSec);
    let maxEndPrev = intervals[0];
    for (let i = 1; i < intervals.length; i += 1) {
      const curr = intervals[i]!;
      if (maxEndPrev !== undefined && curr.startSec < maxEndPrev.endSec - EPSILON) {
        errors.push(
          `Overlapping steps on track ${track}: '${maxEndPrev.id}' [${maxEndPrev.startSec}s, ${maxEndPrev.endSec}s] overlaps '${curr.id}' [${curr.startSec}s, ${curr.endSec}s]`,
        );
      }
      if (maxEndPrev === undefined || curr.endSec > maxEndPrev.endSec) {
        maxEndPrev = curr;
      }
    }
  }

  for (const [track, cuts] of cutsByTrack.entries()) {
    cuts.sort((a, b) => a.startSec - b.startSec);
    for (let i = 1; i < cuts.length; i += 1) {
      const prev = cuts[i - 1]!;
      const curr = cuts[i]!;
      if (Math.abs(curr.startSec - prev.startSec) <= 1e-6) {
        errors.push(
          `Duplicate cut timestamp on track ${track}: '${prev.id}' and '${curr.id}' at ${curr.startSec}s`,
        );
      }
    }
  }

  return PlanValidationReceiptSchema.parse({
    valid: errors.length === 0,
    errors,
    warnings,
  });
}
