/**
 * The tester feedback page (feedback.html): who's testing and on what, then each function marked
 * works / doesn't work / not tried with a comment, then general comments. No sign-in: answers go to
 * feedback_v1 (platform feedback-server.js), which checks and limits them. A draft is kept on this
 * device until it's sent. The list of functions is feedback-items.js.
 */

import './feedback.css';
import firebase from 'firebase/compat/app';
import 'firebase/compat/functions';
import { createApiClient, firebaseCallable } from '@questconquer/platform/client';
import { firebaseConfig } from './firebase-config.js';
import { FEEDBACK_PLATFORMS, FEEDBACK_GROUPS, FEEDBACK_ITEMS, appliesTo } from './feedback-items.js';

const app = firebase.initializeApp(firebaseConfig);
const feedback = createApiClient(firebaseCallable(app))('feedback', 1);

const $ = id => document.getElementById(id);
const DRAFT_KEY = 'qc.feedbackDraft';
const STATUSES = [
    { id: 'works', label: 'Works' },
    { id: 'broken', label: 'Doesn\'t work' },
    { id: 'untested', label: 'Not tried' }
];

function escapeHtml(text) {
    const div = document.createElement('div');
    div.textContent = text == null ? '' : String(text);
    return div.innerHTML;
}

// --- The draft: kept on this device until it's sent ---

function readDraft() {
    try {
        return JSON.parse(localStorage.getItem(DRAFT_KEY) || '{}');
    } catch (error) {
        return {};
    }
}

function saveDraft() {
    try {
        localStorage.setItem(DRAFT_KEY, JSON.stringify(collect()));
    } catch (error) { /* storage blocked: the form still works */ }
}

function clearDraft() {
    try { localStorage.removeItem(DRAFT_KEY); } catch (error) { /* nothing to clear */ }
}

// A guess at the platform, so most testers don't have to choose
function guessPlatform() {
    const ua = navigator.userAgent;
    return /Android|iPhone|iPad|Mobile/i.test(ua) ? 'web-phone' : 'web-computer';
}

// --- Rendering ---

function renderItems(results = {}) {
    const platform = $('fbPlatform').value;
    $('fbAppVersionRow').hidden = !['iphone-app', 'android-app'].includes(platform);
    $('fbItems').innerHTML = FEEDBACK_GROUPS.map((group) => {
        const items = group.items.filter(item => appliesTo(item, platform));
        if (!items.length) return '';
        return `
            <fieldset class="fb-group">
                <legend>${escapeHtml(group.title)}</legend>
                ${items.map((item) => {
                    const answer = results[item.id] || {};
                    const status = answer.status || 'untested';
                    return `
                    <div class="fb-item ${status}" data-item="${item.id}">
                        <div class="fb-item-label">${escapeHtml(item.label)}${item.hint ? `<small>${escapeHtml(item.hint)}</small>` : ''}</div>
                        <div class="fb-choices" role="radiogroup" aria-label="${escapeHtml(item.label)}">
                            ${STATUSES.map(s => `
                                <label class="fb-choice ${s.id}">
                                    <input type="radio" name="st-${item.id}" value="${s.id}" ${s.id === status ? 'checked' : ''} />
                                    <span>${s.label}</span>
                                </label>`).join('')}
                        </div>
                        <textarea class="fb-comment" rows="2" maxlength="1000" placeholder="${status === 'broken' ? 'What happened? What did you expect?' : 'Comment (optional)'}" ${status === 'untested' ? 'hidden' : ''}>${escapeHtml(answer.comment || '')}</textarea>
                    </div>`;
                }).join('')}
            </fieldset>`;
    }).join('');
    renderProgress();
}

function renderProgress() {
    const answers = collect().results;
    const shown = [...document.querySelectorAll('.fb-item')].length;
    const tried = Object.values(answers).filter(a => a.status !== 'untested').length;
    const broken = Object.values(answers).filter(a => a.status === 'broken').length;
    $('fbProgress').textContent = `${tried} of ${shown} checked${broken ? ` · ${broken} not working` : ''}`;
}

// --- Reading the form ---

function collect() {
    const results = {};
    document.querySelectorAll('.fb-item').forEach((row) => {
        const checked = row.querySelector('input[type="radio"]:checked');
        const status = checked ? checked.value : 'untested';
        const comment = row.querySelector('.fb-comment').value.trim();
        if (status !== 'untested' || comment) results[row.dataset.item] = { status, comment };
    });
    return {
        name: $('fbName').value,
        email: $('fbEmail').value,
        platform: $('fbPlatform').value,
        deviceModel: $('fbDevice').value,
        osVersion: $('fbOs').value,
        appVersion: $('fbAppVersion').value,
        results,
        comments: $('fbComments').value
    };
}

function message(text, type = '') {
    $('fbMessage').textContent = text;
    $('fbMessage').className = `fb-message ${type}`;
}

// --- Start ---

function start() {
    $('fbPlatform').innerHTML = FEEDBACK_PLATFORMS.map(p => `<option value="${p.id}">${escapeHtml(p.label)}</option>`).join('');
    const draft = readDraft();
    $('fbName').value = draft.name || '';
    $('fbEmail').value = draft.email || '';
    $('fbPlatform').value = draft.platform || guessPlatform();
    $('fbDevice').value = draft.deviceModel || '';
    $('fbOs').value = draft.osVersion || '';
    $('fbAppVersion').value = draft.appVersion || '';
    $('fbComments').value = draft.comments || '';
    renderItems(draft.results || {});
}

$('fbPlatform').addEventListener('change', () => {
    renderItems(collect().results);
    saveDraft();
});

$('fbItems').addEventListener('change', (e) => {
    if (e.target.type !== 'radio') return;
    const row = e.target.closest('.fb-item');
    row.className = `fb-item ${e.target.value}`;
    const comment = row.querySelector('.fb-comment');
    comment.hidden = e.target.value === 'untested' && !comment.value;
    comment.placeholder = e.target.value === 'broken' ? 'What happened? What did you expect?' : 'Comment (optional)';
    if (e.target.value === 'broken') comment.focus();
    renderProgress();
    saveDraft();
});

$('feedbackForm').addEventListener('input', () => saveDraft());

$('feedbackForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const answers = collect();
    if (answers.name.trim().length < 2) return message('Please give your name.', 'error');
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(answers.email.trim())) return message('Please give a valid email address.', 'error');
    if (!Object.keys(answers.results).length && !answers.comments.trim()) return message('Mark at least one function, or leave a comment.', 'error');
    const broken = Object.entries(answers.results).filter(([, a]) => a.status === 'broken' && !a.comment);
    if (broken.length && !confirm(`${broken.length} thing${broken.length === 1 ? '' : 's'} marked "Doesn't work" ${broken.length === 1 ? 'has' : 'have'} no comment. A short description helps a lot. Send anyway?`)) return;
    $('fbSubmit').disabled = true;
    message('Sending…');
    try {
        await feedback('response.submit', answers);
        clearDraft();
        $('feedbackForm').hidden = true;
        $('fbThanks').hidden = false;
        window.scrollTo(0, 0);
    } catch (error) {
        message(error.message || 'Could not send: please try again.', 'error');
    } finally {
        $('fbSubmit').disabled = false;
    }
});

// Another response (e.g. a different phone): keep who they are, clear the answers
$('fbAgain').addEventListener('click', () => {
    const { name, email } = collect();
    $('fbComments').value = '';
    $('fbDevice').value = '';
    $('fbOs').value = '';
    $('fbAppVersion').value = '';
    $('fbName').value = name;
    $('fbEmail').value = email;
    renderItems({});
    message('');
    $('fbThanks').hidden = true;
    $('feedbackForm').hidden = false;
});

start();
