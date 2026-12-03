// An absent marker is a legacy delivery. New deliveries start explicitly unpublished.
export const runnerAnswerPublished = (turn) => Boolean(turn.delivery) && turn.runner_published_at !== null;

export function matchesRunnerReplyBinding(binding, artifact) {
  const stored = artifact?.journal_reply_binding;
  return Boolean(binding && stored?.revision === binding.revision && stored.generation === binding.generation);
}

export function runnerAnswersOutsideModelContext(record, binding) {
  return new Set(record.runtime_turns
    .filter((turn) => turn.delivery && (!runnerAnswerPublished(turn) || !matchesRunnerReplyBinding(binding, turn.runner_reading)))
    .map((turn) => turn.assistant_turn_id));
}
