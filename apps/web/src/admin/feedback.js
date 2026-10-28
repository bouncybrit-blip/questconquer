/**
 * The admin page's Feedback tab: what testers reported on feedback.html.
 * - Summary: each function across responses (works / doesn't work / not tried), problems first, with
 *   every comment testers left.
 * - Responses: newest first; each in full. A tester's email is sealed: revealing it needs a reason
 *   and a passkey check (pii_v1), and it's audited.
 * - Download as CSV (one row per response and function). Junk or test responses can be deleted.
 * - Test runs: a response from a run's email link shows the run (its session ID) and when it started.
 * - Signed-up testers (tester-signup.html): phone, system, runs and responses.
 * Responses are read live (database rules: organisers with an organiser session).
 */

import { services, $, escapeHtml, showFormMessage } from './context.js';
import { FEEDBACK_ITEMS, FEEDBACK_PLATFORMS, platformLabel } from '../feedback-items.js';

let responses = [];
let testers = [];
let selected = null;
const emails = {};   // response ID -> revealed email (this page view only)

const day = ms => new Date(ms).toLocaleString();
const labelOf = id => (FEEDBACK_ITEMS.find(i => i.id === id) || { label: id }).label;

export function startFeedback() {
    $('feedbackPlatform').innerHTML = '<option value="">All platforms</option>' +
        FEEDBACK_PLATFORMS.map(p => `<option value="${p.id}">${escapeHtml(p.label)}</option>`).join('');
    services.db.collection('testerFeedback').orderBy('submittedAt', 'desc').onSnapshot((snap) => {
        responses = snap.docs.map(doc => ({ id: doc.id, ...doc.data() }));
        render();
    }, (error) => {
        $('feedbackSummary').innerHTML = `<div class="message error">Could not load feedback: ${escapeHtml(error.message)}</div>`;
    });
    services.db.collection('testers').orderBy('signedUpAt', 'desc').onSnapshot((snap) => {
        testers = snap.docs.map(doc => ({ id: doc.id, ...doc.data() }));
        renderTesters();
    }, (error) => {
        $('feedbackTesters').innerHTML = `<div class="message error">Could not load testers: ${escapeHtml(error.message)}</div>`;
    });
    $('feedbackPlatform').addEventListener('change', render);
}

function renderTesters() {
    $('feedbackTesters').innerHTML = testers.length ? `
        <div class="audit-scroll"><table class="audit-table">
            <thead><tr><th>Tester</th><th>Phone</th><th>System</th><th>Runs</th><th>Responses</th><th>Signed up</th></tr></thead>
            <tbody>${testers.map(t => `<tr>
                <td><b>${escapeHtml(t.name)}</b></td>
                <td>${escapeHtml([t.brand, t.model].filter(Boolean).join(' '))}</td>
                <td>${escapeHtml(`${t.os === 'iphone' ? 'iOS' : 'Android'} ${t.osVersion || ''}`)}</td>
                <td>${t.runs || 0}${t.lastRunAt ? `<br><small>last ${escapeHtml(new Date(t.lastRunAt).toLocaleDateString())}</small>` : ''}</td>
                <td>${responses.filter(r => r.emailHash === t.id).length}</td>
                <td>${escapeHtml(new Date(t.signedUpAt).toLocaleDateString())}</td>
            </tr>`).join('')}</tbody>
        </table></div>` : '<div class="empty">No testers yet. They sign up on /tester-signup.html</div>';
}

// Open one response (e.g. from an alert)
export function showFeedback(id) {
    selected = id;
    render();
}

function shown() {
    const platform = $('feedbackPlatform').value;
    return responses.filter(r => !platform || r.platform === platform);
}

function render() {
    const list = shown();
    const testers = new Set(list.map(r => r.emailHash)).size;
    $('feedbackCount').textContent = `${list.length} response${list.length === 1 ? '' : 's'} from ${testers} tester${testers === 1 ? '' : 's'}`;
    renderSummary(list);
    renderList(list);
    renderDetail();
    renderTesters();
}

function renderSummary(list) {
    const rows = FEEDBACK_ITEMS.map((item) => {
        const answers = list.map(r => ({ r, a: (r.results || {})[item.id] })).filter(x => x.a);
        const count = s => answers.filter(x => x.a.status === s).length;
        return { item, works: count('works'), broken: count('broken'), untested: count('untested'), comments: answers.filter(x => x.a.comment) };
    }).filter(row => row.works || row.broken || row.comments.length)
        .sort((a, b) => b.broken - a.broken || b.comments.length - a.comments.length);
    $('feedbackSummary').innerHTML = rows.length ? `
        <div class="audit-scroll"><table class="audit-table">
            <thead><tr><th>Function</th><th>Works</th><th>Doesn't work</th><th>Not tried</th><th>Comments</th></tr></thead>
            <tbody>${rows.map(row => `<tr class="${row.broken ? 'fb-row-broken' : ''}">
                <td><b>${escapeHtml(row.item.label)}</b><br><small>${escapeHtml(row.item.group)}</small></td>
                <td>${row.works || ''}</td>
                <td>${row.broken ? `<span class="alert-severity critical">${row.broken}</span>` : ''}</td>
                <td>${row.untested || ''}</td>
                <td>${row.comments.map(({ r, a }) => `<div class="fb-quote ${a.status}"><small>${escapeHtml(r.name)} · ${escapeHtml(platformLabel(r.platform))}${r.deviceModel ? ` · ${escapeHtml(r.deviceModel)}` : ''}:</small> ${escapeHtml(a.comment)}</div>`).join('')}</td>
            </tr>`).join('')}</tbody>
        </table></div>` : '<div class="empty">No answers yet</div>';
}

function renderList(list) {
    $('feedbackList').innerHTML = list.length ? list.map(r => `
        <button class="player-row ${r.id === selected ? 'active' : ''}" data-feedback="${escapeHtml(r.id)}">
            <b>${escapeHtml(r.name)}</b>
            <small>${escapeHtml(platformLabel(r.platform))} · ${escapeHtml(new Date(r.submittedAt).toLocaleDateString())}${r.counts && r.counts.broken ? ` · <span class="fb-broken-count">${r.counts.broken} ✗</span>` : ''}</small>
        </button>`).join('') : '<div class="empty">No responses yet. Testers fill in /feedback.html</div>';
}

function renderDetail() {
    const r = responses.find(x => x.id === selected);
    if (!r) {
        $('feedbackDetail').innerHTML = '<div class="empty">Choose a response</div>';
        return;
    }
    const answers = Object.entries(r.results || {}).sort((a, b) => (a[1].status === 'broken' ? -1 : 0) - (b[1].status === 'broken' ? -1 : 0));
    const STATUS = { works: '✓ Works', broken: '✗ Doesn\'t work', untested: 'Not tried' };
    $('feedbackDetail').innerHTML = `
        <div class="admin-card">
            <h3>${escapeHtml(r.name)}</h3>
            <div class="record-grid">
                <span>Email</span><span>${emails[r.id] ? escapeHtml(emails[r.id]) : '<button class="small secondary" data-reveal-email>Reveal (passkey)</button>'}</span>
                <span>Platform</span><span>${escapeHtml(platformLabel(r.platform))}</span>
                <span>Device</span><span>${escapeHtml([r.deviceModel, r.osVersion].filter(Boolean).join(' · ') || '-')}</span>
                <span>App version</span><span>${escapeHtml(r.appVersion || '-')}</span>
                <span>Test run</span><span>${r.runId ? `${escapeHtml(day(r.runStartedAt))}<br><small>Session <code>${escapeHtml(r.runId)}</code></small>` : '-'}</span>
                <span>Sent</span><span>${escapeHtml(day(r.submittedAt))}</span>
                <span>Responses from this tester</span><span>${responses.filter(x => x.emailHash === r.emailHash).length}</span>
            </div>
            <div id="feedbackRevealMessage" class="message"></div>
        </div>
        <div class="admin-card">
            <h3>Functions</h3>
            ${answers.length ? answers.map(([id, a]) => `
                <div class="team-note fb-answer ${a.status}"><b>${escapeHtml(STATUS[a.status] || a.status)}</b> · ${escapeHtml(labelOf(id))}${a.comment ? `<div>${escapeHtml(a.comment)}</div>` : ''}</div>`).join('') : '<div class="quest-meta">None marked</div>'}
        </div>
        <div class="admin-card">
            <h3>Other comments</h3>
            <div class="appeal-text">${escapeHtml(r.comments || '-')}</div>
        </div>
        <button type="button" class="small cancel" data-delete-feedback>Delete this response</button>`;
}

$('feedbackList').addEventListener('click', (e) => {
    const row = e.target.closest('[data-feedback]');
    if (row) showFeedback(row.dataset.feedback);
});

$('feedbackDetail').addEventListener('click', async (e) => {
    if (e.target.closest('[data-delete-feedback]')) {
        if (!confirm('Delete this response? (e.g. junk or a test) It can\'t be undone.')) return;
        try {
            await services.db.collection('testerFeedback').doc(selected).delete();
            selected = null;
        } catch (error) {
            alert('Could not delete it: ' + error.message);
        }
        return;
    }
    if (!e.target.closest('[data-reveal-email]')) return;
    const reason = prompt('Why do you need this tester\'s email? (recorded in the audit log)');
    if (reason === null) return;
    const message = $('feedbackRevealMessage');
    try {
        const { fields } = await services.identity.withPasskey('pii', null, grantId => services.audit.reveal({ grantId, reason, feedbackId: selected }));
        emails[selected] = fields.email;
        renderDetail();
    } catch (error) {
        showFormMessage(message, error.name === 'NotAllowedError' ? 'The passkey check was cancelled.' : error.message, 'error');
    }
});

// One row per response and function, for a spreadsheet (emails stay out: they're sealed)
$('feedbackCsv').addEventListener('click', () => {
    const quote = v => `"${String(v == null ? '' : v).replace(/"/g, '""')}"`;
    const lines = [['Sent', 'Tester', 'Platform', 'Device', 'System', 'App version', 'Run started', 'Session', 'Group', 'Function', 'Result', 'Comment'].map(quote).join(',')];
    for (const r of shown()) {
        const base = [new Date(r.submittedAt).toISOString(), r.name, platformLabel(r.platform), r.deviceModel, r.osVersion, r.appVersion,
            r.runStartedAt ? new Date(r.runStartedAt).toISOString() : '', r.runId || ''];
        for (const [id, a] of Object.entries(r.results || {})) {
            const item = FEEDBACK_ITEMS.find(i => i.id === id) || { group: '', label: id };
            lines.push([...base, item.group, item.label, a.status, a.comment].map(quote).join(','));
        }
        if (r.comments) lines.push([...base, '', 'Other comments', '', r.comments].map(quote).join(','));
    }
    const link = document.createElement('a');
    link.href = URL.createObjectURL(new Blob([lines.join('\n')], { type: 'text/csv' }));
    link.download = `questconquer-feedback-${new Date().toISOString().slice(0, 10)}.csv`;
    link.click();
    URL.revokeObjectURL(link.href);
});
