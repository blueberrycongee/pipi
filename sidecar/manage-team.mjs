export const TEAM_ACTIONS = {
  "group.list": "List your local groups, unread counts and responders (limit?, offset?).",
  "group.read": "Read recent excerpts in a group you belong to (groupId, limit?, offset? from newest). Leaves unread counts unchanged.",
  "group.create": "Create a local group (name, memberPersonaIds of 2–32 existing Super Agents including you, defaultPersonaId? from that roster).",
  "group.update": "Edit a group you belong to (groupId, name?, memberPersonaIds? replaces the roster and must include you, defaultPersonaId? must be a member).",
  "group.mark_read": "Clear the shared unread count for a group you belong to (groupId).",
  "group.assign": "Hand work to another member as yourself (groupId, personaId, message). Visible in your group, subject to session_send and 4 hops. Returns groupMessageId and delivery state.",
  "group.stop": "Stop a member's work only in your group, including its queued handoffs and subtasks (groupId, personaId).",
  "group.delete": "Dissolve a group you belong to and remove its history (groupId). Requires live owner confirmation in the app.",
  "task.inbox": "List pending, blocked, failed and interrupted local sessions across assistants (limit?, offset?). Group work is members only. To wake yourself on a session event, use automations with a session source and omit target.",
  "task.status": "Check local state, queue and pending decisions (sessionId). Group work is members only. Use session_read for details. Only ancestors within runtime authority may answer via session_send.",
  "task.events": "Review recent local automation delivery receipts for your own triggers and wakes (limit?, offset?). Fired records dispatch only.",
  "task.retry": "Send one recovery message to a failed or interrupted local session with no pending work (sessionId, message). Check task.status for canRetry. Group work stays in its original group. Use group.assign during group turns or if a peer's original route is unknown.",
};
