/**
 * The admin page's Alerts tab: things an organiser should look at, raised by the server
 * (questionable names, organiser rights, passkeys, failed passkey checks, personal data viewed,
 * refused nicknames). Each can be acknowledged ("seen, looking into it") or resolved, with a note;
 * every change is audited. The tab's badge counts open alerts.
 */

import { services, state, $, escapeHtml, playerLabel, teamLabel } from './context.js';

const SEVERITY = { critical: { label: 'Critical', css: 'critical' }, warning: { label: 'Warning', css: 'warning' }, info: { label: 'Info', css: 'info' } };
const STATUS_LABELS = { open: 'Open', acknowledged: 'Acknowledged', resolved: 'Resolved' };
let alerts = [];

export function startAlerts(onSubject) {
    services.alerts.subscribe((list) => {
        alerts = list;
        renderAlerts();
    });
    $('alertFilter').addEventListener('change', renderAlerts);
    $('alertList').addEventListener('click', async (e) => {
        const subject = e.target.closest('[data-subject-kind]');
        if (subject) {
            e.preventDefault();
            onSubject(subject.dataset.subjectKind, subject.dataset.subjectId);
            return;
        }
        const button = e.target.closest('[data-alert-status]');
        if (!button) return;
        const note = button.dataset.alertStatus === 'resolved' ? prompt('Note (optional): what was done?') : null;
        if (note === null && button.dataset.alertStatus === 'resolved') return;   // cancelled
        button.disabled = true;
        try {
            await services.alerts.update(button.dataset.alertId, button.dataset.alertStatus, note || null);
        } catch (error) {
            alert('Could not update the alert: ' + error.message);
            button.disabled = false;
        }
    });
}

function subjectLink(subject) {
    if (!subject || !subject.id) return '';
    const quest = subject.kind === 'quest' ? state.quests.find(q => q.id === subject.id) : null;
    const name = subject.kind === 'team' ? teamLabel(subject.id) : subject.kind === 'quest' ? (quest ? quest.title : 'a deleted quest')
        : subject.kind === 'feedback' ? 'the response' : subject.kind === 'tester' ? 'the testers list' : playerLabel(subject.id);
    return `<a href="#" data-subject-kind="${escapeHtml(subject.kind)}" data-subject-id="${escapeHtml(subject.id)}">${escapeHtml(name)}</a>`;
}

export function renderAlerts() {
    const filter = $('alertFilter').value;
    const open = alerts.filter(a => a.status === 'open').length;
    $('alertBadge').textContent = open || '';
    $('alertSummary').textContent = `${open} open · ${alerts.filter(a => a.status === 'acknowledged').length} acknowledged · ${alerts.filter(a => a.status === 'resolved').length} resolved`;
    const shown = alerts.filter(a => filter === 'all' || (filter === 'open' ? a.status === 'open' : a.status !== 'resolved'));
    $('alertList').innerHTML = shown.length === 0 ? '<div class="empty">Nothing needs your attention</div>' : shown.map((a) => {
        const severity = SEVERITY[a.severity] || SEVERITY.warning;
        const last = (a.history || [])[a.history.length - 1];
        const actions = [
            a.status !== 'acknowledged' && a.status !== 'resolved' ? `<button class="small secondary" data-alert-id="${a.id}" data-alert-status="acknowledged">Acknowledge</button>` : '',
            a.status !== 'resolved' ? `<button class="small finish" data-alert-id="${a.id}" data-alert-status="resolved">Resolve</button>` : `<button class="small secondary" data-alert-id="${a.id}" data-alert-status="open">Reopen</button>`
        ].join('');
        return `
            <div class="admin-alert ${severity.css} ${a.status}">
                <div class="admin-alert-head">
                    <span class="alert-severity ${severity.css}">${severity.label}</span>
                    <b>${escapeHtml(a.title)}</b>
                    ${a.subject ? `<span>· ${subjectLink(a.subject)}</span>` : ''}
                    <span class="alert-status">${STATUS_LABELS[a.status] || a.status}</span>
                </div>
                ${a.detail ? `<div class="admin-alert-detail">${escapeHtml(a.detail)}</div>` : ''}
                <div class="quest-meta">${escapeHtml(new Date(a.lastSeenAt).toLocaleString())}${a.count > 1 ? ` · ${a.count} times since ${escapeHtml(new Date(a.createdAt).toLocaleDateString())}` : ''}${last ? ` · ${escapeHtml(STATUS_LABELS[last.status])} by ${escapeHtml(playerLabel(last.by))}${last.note ? `: “${escapeHtml(last.note)}”` : ''}` : ''}</div>
                <div class="admin-alert-actions">${actions}</div>
            </div>`;
    }).join('');
}

// Names in alerts follow nickname and team changes
export function alertsPeopleChanged() {
    if (alerts.length) renderAlerts();
}
