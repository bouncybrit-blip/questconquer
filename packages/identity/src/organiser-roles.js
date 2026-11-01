/**
 * Organiser levels: what each organiser can do. One organiser can hold several. Stored as
 * admins/{uid}.roles; a record without roles (one added by hand in the Firebase console, as the first
 * organiser of a new project must be, and those from before levels) is a super admin.
 *
 * Shared by the server (checks), the admin page (which tabs to show); firestore.rules checks them too.
 */

const ORGANISER_ROLES = {
  superadmin: { label: 'Super admin', does: 'Everything, including adding and removing organisers' },
  useradmin: { label: 'User admin', does: 'Players: records, personal data, suspensions, appeals, verification' },
  teamadmin: { label: 'Team admin', does: 'Teams: creating, dissolving, paid features' },
  questadmin: { label: 'Quest admin', does: 'Quests and the quest builder' },
  settingsadmin: { label: 'Settings admin', does: 'Game settings, categories, runoff events, prices' },
  auditadmin: { label: 'Audit admin', does: 'The audit log and alerts' },
  feedbackadmin: { label: 'Feedback admin', does: 'Tester feedback and sign-ups' }
};

// Which level opens each tab of the admin page
const SECTION_ROLES = {
  quests: 'questadmin', builder: 'questadmin', teams: 'teamadmin', players: 'useradmin', settings: 'settingsadmin',
  alerts: 'auditadmin', feedback: 'feedbackadmin', audit: 'auditadmin', organisers: 'superadmin'
};

const rolesOf = admin => (admin && Array.isArray(admin.roles)
  ? admin.roles.filter(role => ORGANISER_ROLES[role])
  : ['superadmin']);

// A super admin can do everything; anyone else needs one of the levels named
const hasRole = (roles, ...wanted) => roles.includes('superadmin') || wanted.some(role => roles.includes(role));

export { ORGANISER_ROLES, SECTION_ROLES, rolesOf, hasRole };
