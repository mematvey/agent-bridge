export const managementCapability = "session-management-v1";

export const deletionRule = `Перед каждым удалением вызови preview_delete. Покажи пользователю проект и точный список всех чатов с ID, названиями, состояниями и потомками. В одном-двух предложениях объясни, о чём они, чем ещё пригодятся и что будет потеряно. Спроси, точно ли пользователь хочет удалить именно перечисленные чаты. Дождись явного подтверждения пользователя после показа списка. Только тогда вызови confirm_delete с тем же проектом, ID, токеном и confirmed=true. Общее поручение, согласие на разработку и разрешение агента не подходят. При изменении дерева начни заново. Автоматическое подтверждение запрещено.`;

export const operations = {
  list_sessions: "List sessions in a registered project",
  get_session: "Inspect one session by session_id",
  get_task_team: "Inspect descendants by task_id or session_id",
  get_task_question: "Get the current pending question for a verified task's session",
  reply_task_question: "Reply to the current pending question for a verified task's session",
  cancel_task: "Cancel the current team by task_id and reconcile on retry",
  stop_session: "Stop one exact session by session_id and run_id",
  archive_session: "Archive one idle session by session_id",
  restore_session: "Restore one archived session by session_id",
  preview_archive: "Preview archive candidates by explicit ids",
  preview_delete: deletionRule,
  confirm_delete: deletionRule
};
