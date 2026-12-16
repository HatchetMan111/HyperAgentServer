"use strict";

const TERMINAL_STATUSES = new Set(["completed", "failed", "cancelled"]);

function isTerminal(status) {
  return TERMINAL_STATUSES.has(status);
}

function clip(value, max = 8000) {
  if (typeof value !== "string") return "";
  return value.length > max ? `${value.slice(0, max)}…` : value;
}

function sanitizeStep(step) {
  const agentOutput =
    step && step.agentOutput && typeof step.agentOutput === "object"
      ? step.agentOutput
      : {};
  const action =
    agentOutput.action && typeof agentOutput.action === "object"
      ? agentOutput.action
      : {};
  const actionOutput =
    step && step.actionOutput && typeof step.actionOutput === "object"
      ? step.actionOutput
      : {};

  let params = action.params ?? null;
  if (params !== null) {
    try {
      params = JSON.parse(JSON.stringify(params));
    } catch (_err) {
      params = String(params);
    }
  }

  return {
    idx: Number.isInteger(step && step.idx) ? step.idx : 0,
    thoughts: clip(agentOutput.thoughts || "", 8000),
    memory: clip(agentOutput.memory || "", 2000),
    action: {
      type: typeof action.type === "string" ? action.type : "unknown",
      params,
    },
    success: actionOutput.success === true,
    message: clip(
      typeof actionOutput.message === "string"
        ? actionOutput.message
        : String(actionOutput.message ?? ""),
      8000
    ),
  };
}

function toSummary(run) {
  return {
    id: run.id,
    task: run.task,
    url: run.url || "",
    provider: run.provider,
    model: run.model,
    status: run.status,
    createdAt: run.createdAt,
    startedAt: run.startedAt ?? null,
    finishedAt: run.finishedAt ?? null,
    durationMs: run.durationMs ?? null,
    stepCount: Array.isArray(run.steps) ? run.steps.length : 0,
    outputPreview: clip(run.output || "", 220),
    error: run.error || null,
    maxSteps: run.maxSteps,
    visualMode: run.visualMode,
    useDomCache: run.useDomCache,
    cdpActions: run.cdpActions,
    liveView: run.liveView !== false,
  };
}

function toDetail(run) {
  const { actionCache, ...rest } = run;
  return {
    ...rest,
    steps: Array.isArray(run.steps) ? run.steps : [],
    hasActionCache: !!actionCache,
  };
}

module.exports = {
  TERMINAL_STATUSES,
  isTerminal,
  clip,
  sanitizeStep,
  toSummary,
  toDetail,
};
