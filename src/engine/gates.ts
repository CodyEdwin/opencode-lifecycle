import type {
  ApprovalGate,
  Evidence,
  GateCheck,
  GateContext,
  GateResult,
  Phase,
  RunState,
  Snapshot,
} from "./types.js";

export function isFresh(evidence: Evidence, snapshot: Snapshot): boolean {
  if (!evidence.snapshot) return false;
  return (
    evidence.snapshot.dirtyHash === snapshot.dirtyHash &&
    (evidence.snapshot.head ?? null) === (snapshot.head ?? null)
  );
}

export function latestEvidence(
  run: RunState,
  predicate: (evidence: Evidence) => boolean,
): Evidence | undefined {
  for (let index = run.evidence.length - 1; index >= 0; index -= 1) {
    const evidence = run.evidence[index];
    if (predicate(evidence)) return evidence;
  }
  return undefined;
}

export function latestEvidenceByName(run: RunState, name: string): Evidence | undefined {
  return latestEvidence(run, (evidence) => evidence.name === name);
}

function check(
  id: string,
  label: string,
  ok: boolean,
  kind: GateCheck["kind"] = "work",
  detail?: string,
): GateCheck {
  return detail ? { id, label, ok, detail, kind } : { id, label, ok, kind };
}

export function approvalCheck(gate: ApprovalGate, run: RunState): GateCheck {
  const approval = run.approvals[gate];
  const title = gate === "plan" ? "Plan" : "Release";
  if (approval?.decision === "approved") {
    return check(
      "approval",
      `${title} approved by a human`,
      true,
      "approval",
      approval.notes ? `Notes: ${approval.notes}` : undefined,
    );
  }
  if (approval?.decision === "rejected") {
    return check(
      "approval",
      `${title} approved by a human`,
      false,
      "approval",
      `${title} was rejected${approval.notes ? `: ${approval.notes}` : ""}. Address the feedback before requesting approval again.`,
    );
  }
  if (run.pendingApproval?.gate === gate) {
    return check(
      "approval",
      `${title} approved by a human`,
      false,
      "approval",
      "Approval requested. Waiting for the human to answer the approval form.",
    );
  }
  return check(
    "approval",
    `${title} approved by a human`,
    false,
    "approval",
    "Not requested yet. Call the lifecycle tool with action=advance to open the approval form once everything else is ready.",
  );
}

function tasksChecks(run: RunState): GateCheck[] {
  const checks: GateCheck[] = [];
  checks.push(
    check(
      "tasks-defined",
      "At least one task is planned",
      run.tasks.length > 0,
      "work",
      run.tasks.length > 0 ? `${run.tasks.length} task(s)` : "Define tasks with action=plan first.",
    ),
  );

  const open = run.tasks.filter((task) => task.status === "todo" || task.status === "doing");
  checks.push(
    check(
      "tasks-finished",
      "All tasks are done or skipped",
      run.tasks.length > 0 && open.length === 0,
      "work",
      open.length > 0
        ? `Open tasks: ${open.map((task) => `${task.id} (${task.status}) ${task.title}`).join("; ")}`
        : undefined,
    ),
  );

  const skippedWithoutReason = run.tasks.filter(
    (task) => task.status === "skipped" && !task.detail?.trim(),
  );
  checks.push(
    check(
      "skipped-reasons",
      "Skipped tasks have a recorded reason",
      skippedWithoutReason.length === 0,
      "work",
      skippedWithoutReason.length > 0
        ? `Skipped without a reason (set detail when skipping): ${skippedWithoutReason.map((task) => task.id).join(", ")}`
        : undefined,
    ),
  );
  return checks;
}

function verifyChecks(run: RunState, context: GateContext): GateCheck[] {
  const checks: GateCheck[] = [];
  const required = context.verifyCommands;

  if (required.length > 0) {
    for (const command of required) {
      const evidence = latestEvidenceByName(run, command.name);
      if (!evidence) {
        checks.push(
          check(
            `verify-${command.name}`,
            `Verification "${command.name}" passes on the current workspace`,
            false,
            "evidence",
            `No evidence recorded. Run \`${command.command}\` and record it with action=evidence name="${command.name}" status=pass (observed command runs are captured automatically).`,
          ),
        );
        continue;
      }
      if (evidence.status !== "pass") {
        checks.push(
          check(
            `verify-${command.name}`,
            `Verification "${command.name}" passes on the current workspace`,
            false,
            "evidence",
            `Latest result failed${evidence.summary ? `: ${evidence.summary}` : ""}. Fix the failure in Build, or transition to Debug if the cause is unclear.`,
          ),
        );
        continue;
      }
      if (!isFresh(evidence, context.snapshot)) {
        checks.push(
          check(
            `verify-${command.name}`,
            `Verification "${command.name}" passes on the current workspace`,
            false,
            "evidence",
            `Evidence is stale because the workspace changed after it was recorded. Re-run \`${command.command}\` and record it again.`,
          ),
        );
        continue;
      }
      checks.push(
        check(
          `verify-${command.name}`,
          `Verification "${command.name}" passes on the current workspace`,
          true,
          "evidence",
          evidence.command ? `\`${evidence.command}\`` : undefined,
        ),
      );
    }
    return checks;
  }

  const freshPass = latestEvidence(
    run,
    (evidence) =>
      (evidence.kind === "command" || evidence.kind === "check" || evidence.kind === "manual") &&
      evidence.status === "pass" &&
      isFresh(evidence, context.snapshot),
  );
  checks.push(
    check(
      "verify-pass",
      "At least one verification check passes on the current workspace",
      Boolean(freshPass),
      "evidence",
      freshPass
        ? `${freshPass.name}${freshPass.summary ? `: ${freshPass.summary}` : ""}`
        : "No verification commands were detected for this project. Run the appropriate checks and record one with action=evidence status=pass.",
    ),
  );
  return checks;
}

function reviewChecks(run: RunState, context: GateContext): GateCheck[] {
  const checks: GateCheck[] = [];
  const review = latestEvidence(run, (evidence) => evidence.kind === "review");

  if (!review) {
    checks.push(
      check(
        "review-recorded",
        "An independent review is recorded for the current workspace",
        false,
        "evidence",
        "Record the review with action=evidence kind=review status=pass after reviewing the changes.",
      ),
    );
  } else if (review.status !== "pass") {
    checks.push(
      check(
        "review-recorded",
        "An independent review is recorded for the current workspace",
        false,
        "evidence",
        `The latest review failed${review.summary ? `: ${review.summary}` : ""}.`,
      ),
    );
  } else if (!isFresh(review, context.snapshot)) {
    checks.push(
      check(
        "review-recorded",
        "An independent review is recorded for the current workspace",
        false,
        "evidence",
        "The review evidence is stale because the workspace changed after it was recorded. Review the new changes and record a fresh review.",
      ),
    );
  } else {
    checks.push(
      check(
        "review-recorded",
        "An independent review is recorded for the current workspace",
        true,
        "evidence",
        review.summary,
      ),
    );
  }

  const open = run.findings.filter((finding) => finding.status === "open");
  checks.push(
    check(
      "findings-closed",
      "No review findings are open",
      open.length === 0,
      "work",
      open.length > 0
        ? `Open findings: ${open.map((finding) => `${finding.id} [${finding.severity}] ${finding.title}`).join("; ")}`
        : undefined,
    ),
  );

  const invalidAccepted = run.findings.filter(
    (finding) =>
      finding.status === "accepted" &&
      (finding.severity === "blocker" || finding.severity === "major"),
  );
  checks.push(
    check(
      "findings-accepted",
      "No blocker or major finding was accepted instead of fixed",
      invalidAccepted.length === 0,
      "work",
      invalidAccepted.length > 0
        ? `Blocker/major findings must be resolved, not accepted: ${invalidAccepted.map((finding) => finding.id).join(", ")}`
        : undefined,
    ),
  );

  return checks;
}

function criteriaCheck(run: RunState): GateCheck {
  const open = run.criteria.filter((criterion) => criterion.status !== "met");
  return check(
    "criteria-met",
    "All acceptance criteria are met",
    run.criteria.length > 0 && open.length === 0,
    "work",
    run.criteria.length === 0
      ? "No acceptance criteria are defined."
      : open.length > 0
        ? `Open criteria: ${open.map((criterion) => `${criterion.id} ${criterion.text}`).join("; ")}`
        : `${run.criteria.length} criterion/criteria met`,
  );
}

function releaseEvidenceCheck(run: RunState, context: GateContext): GateCheck {
  const release = latestEvidence(run, (evidence) => evidence.kind === "release");
  if (!release) {
    return check(
      "release-evidence",
      "Release outcome is recorded and verified",
      false,
      "evidence",
      "Record the release result with action=evidence kind=release status=pass (publish/deploy outcome, smoke check, or an explicit note that this project has no publish target).",
    );
  }
  if (release.status !== "pass") {
    return check(
      "release-evidence",
      "Release outcome is recorded and verified",
      false,
      "evidence",
      `The latest release evidence failed${release.summary ? `: ${release.summary}` : ""}.`,
    );
  }
  if (!isFresh(release, context.snapshot)) {
    return check(
      "release-evidence",
      "Release outcome is recorded and verified",
      false,
      "evidence",
      "Release evidence is stale because the workspace changed after it was recorded. Re-check the release state and record fresh evidence.",
    );
  }
  return check(
    "release-evidence",
    "Release outcome is recorded and verified",
    true,
    "evidence",
    release.summary,
  );
}

/**
 * Evaluate the gate that must pass to leave `phase` forward (or to finish the run
 * from the final phase). Backward/debug transitions skip the current phase's gate.
 */
export function evaluateGate(phase: Phase, run: RunState, context: GateContext): GateResult {
  const checks: GateCheck[] = [];
  let approvalGate: ApprovalGate | undefined;

  switch (phase) {
    case "plan": {
      checks.push(
        check(
          "goal",
          "Goal is recorded",
          run.goal.trim().length > 0,
          "work",
          run.goal.trim().length === 0 ? "Start the run with a goal." : undefined,
        ),
      );
      checks.push(
        check(
          "brief",
          "Brief captures the problem and constraints",
          Boolean(run.brief?.trim()),
          "work",
          run.brief?.trim() ? undefined : "Write the brief with action=plan brief=\"...\".",
        ),
      );
      checks.push(
        check(
          "plan-summary",
          "Plan approach is documented",
          Boolean(run.planSummary?.trim()),
          "work",
          run.planSummary?.trim() ? undefined : "Write the plan summary with action=plan summary=\"...\".",
        ),
      );
      checks.push(
        check(
          "criteria-defined",
          "At least one acceptance criterion is defined",
          run.criteria.length > 0,
          "work",
          run.criteria.length > 0 ? undefined : "Add acceptance criteria with action=plan criteria=[...].",
        ),
      );
      checks.push(
        check(
          "tasks-defined",
          "At least one task is planned",
          run.tasks.length > 0,
          "work",
          run.tasks.length > 0 ? undefined : "Add tasks with action=plan tasks=[...].",
        ),
      );
      if (context.approvals === "gates") {
        approvalGate = "plan";
        checks.push(approvalCheck("plan", run));
      }
      break;
    }
    case "build": {
      checks.push(...tasksChecks(run));
      break;
    }
    case "verify": {
      checks.push(...verifyChecks(run, context));
      break;
    }
    case "debug": {
      const round = run.debug;
      checks.push(
        check(
          "debug-symptom",
          "Failure symptom is recorded",
          Boolean(round?.symptom?.trim()),
          "work",
          round?.symptom?.trim() ? round.symptom : "Enter debug with a reason describing the symptom.",
        ),
      );
      checks.push(
        check(
          "debug-root-cause",
          "Root cause is identified",
          Boolean(round?.rootCause?.trim()),
          "work",
          round?.rootCause?.trim()
            ? round.rootCause
            : "Record the root cause with action=root_cause summary=\"...\".",
        ),
      );
      checks.push(
        check(
          "debug-reproduction",
          "A reproduction or failing regression test is recorded",
          Boolean(round?.reproduction?.trim()),
          "work",
          round?.reproduction?.trim()
            ? round.reproduction
            : "Record how the failure is reproduced with action=root_cause reproduction=\"...\".",
        ),
      );
      break;
    }
    case "review": {
      checks.push(...reviewChecks(run, context));
      break;
    }
    case "release": {
      checks.push(criteriaCheck(run));
      checks.push(...tasksChecks(run));
      checks.push(...verifyChecks(run, context));
      checks.push(...reviewChecks(run, context));
      checks.push(releaseEvidenceCheck(run, context));
      if (context.approvals === "gates") {
        approvalGate = "release";
        checks.push(approvalCheck("release", run));
      }
      break;
    }
    case "operate": {
      const operateEvidence = latestEvidence(
        run,
        (evidence) => evidence.phase === "operate" && evidence.status === "pass",
      );
      checks.push(
        check(
          "operate-evidence",
          "An operational check passes on the current workspace",
          Boolean(operateEvidence && isFresh(operateEvidence, context.snapshot)),
          "evidence",
          operateEvidence
            ? isFresh(operateEvidence, context.snapshot)
              ? `${operateEvidence.name}${operateEvidence.summary ? `: ${operateEvidence.summary}` : ""}`
              : "Operational evidence is stale because the workspace changed. Re-check and record it again."
            : "Record a post-release health or smoke check with action=evidence name=\"...\" status=pass.",
        ),
      );
      const seriousOpen = run.findings.filter(
        (finding) =>
          finding.status === "open" &&
          (finding.severity === "blocker" || finding.severity === "major"),
      );
      checks.push(
        check(
          "operate-findings",
          "No blocker or major operational issue is open",
          seriousOpen.length === 0,
          "work",
          seriousOpen.length > 0
            ? `Open issues: ${seriousOpen.map((finding) => `${finding.id} [${finding.severity}] ${finding.title}`).join("; ")}`
            : undefined,
        ),
      );
      break;
    }
  }

  const passed = checks.every((item) => item.ok);
  // Release approval is requested before the actual publish/deploy, so the
  // release-outcome evidence is the one check allowed to remain open at that point.
  const readyForApproval =
    approvalGate !== undefined &&
    checks
      .filter(
        (item) =>
          item.kind !== "approval" &&
          !(approvalGate === "release" && item.id === "release-evidence"),
      )
      .every((item) => item.ok);

  return { phase, passed, checks, approvalGate, readyForApproval };
}
