/** The messages between the vision supervisor and its worker process. */
import type { Observation } from "./detector.ts";
import type { FaultKind } from "./native.ts";
import type { AnalyzeOptions, AnalyzeProgress } from "./offline.ts";

/** An offline pass, as plain data that can be sent to the worker. */
export type AnalyzeJob = Omit<AnalyzeOptions, "signal" | "onProgress">;

export type ToWorker =
  | { readonly type: "analyze"; readonly id: string; readonly job: AnalyzeJob }
  | { readonly type: "cancel"; readonly id: string }
  | { readonly type: "fault"; readonly kind: FaultKind };

export type FromWorker =
  | { readonly type: "ready"; readonly pid: number }
  | { readonly type: "observation"; readonly id: string; readonly observation: Observation }
  | { readonly type: "progress"; readonly id: string; readonly progress: AnalyzeProgress }
  | { readonly type: "done"; readonly id: string }
  | {
      readonly type: "error";
      readonly id: string;
      readonly name: string;
      readonly message: string;
      readonly code: string | undefined;
      readonly cancelled: boolean;
    };
