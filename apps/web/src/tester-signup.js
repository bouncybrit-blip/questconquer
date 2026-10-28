/**
 * The tester sign-up page (tester-signup.html): name, email, phone system (iPhone or Android) and
 * version, brand and model. No sign-in: it goes to feedback_v1 tester.signUp (platform
 * feedback-server.js). After that, each recording the tester starts in the app emails them a link
 * to feedback.html for that run.
 */

import './feedback.css';
import firebase from 'firebase/compat/app';
import 'firebase/compat/functions';
import { createApiClient, firebaseCallable } from '@questconquer/platform/client';
import { firebaseConfig } from './firebase-config.js';

const app = firebase.initializeApp(firebaseConfig);
const feedback = createApiClient(firebaseCallable(app))('feedback', 1);

const $ = id => document.getElementById(id);
const os = () => (document.querySelector('input[name="suOs"]:checked') || {}).value || '';

function message(text, type = '') {
    $('suMessage').textContent = text;
    $('suMessage').className = `fb-message ${type}`;
}

// The version prompt and brand follow the phone system
function showOs() {
    const iphone = os() === 'iphone';
    $('suVersionLabel').textContent = iphone ? 'iOS version' : os() === 'android' ? 'Android version' : 'System version';
    $('suVersionHint').textContent = iphone ? 'Settings → General → About → iOS Version' : 'Settings → About phone → Software information';
    $('suOsVersion').placeholder = iphone ? 'e.g. 18.1' : 'e.g. 15';
    if (iphone && !$('suBrand').value) $('suBrand').value = 'Apple';
    if (!iphone && $('suBrand').value === 'Apple') $('suBrand').value = '';
}

// A guess from the browser, so most testers don't have to choose
const ua = navigator.userAgent;
const guess = /iPhone|iPad/.test(ua) ? 'iphone' : /Android/.test(ua) ? 'android' : '';
if (guess) document.querySelector(`input[name="suOs"][value="${guess}"]`).checked = true;
const androidVersion = ua.match(/Android (\d+(?:\.\d+)*)/);
const iosVersion = ua.match(/OS (\d+(?:_\d+)*) like Mac OS X/);
if (androidVersion) $('suOsVersion').value = androidVersion[1];
else if (iosVersion) $('suOsVersion').value = iosVersion[1].replace(/_/g, '.');
showOs();

document.querySelectorAll('input[name="suOs"]').forEach(input => input.addEventListener('change', showOs));

$('signupForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const details = {
        name: $('suName').value.trim(),
        email: $('suEmail').value.trim(),
        os: os(),
        osVersion: $('suOsVersion').value.trim(),
        brand: $('suBrand').value.trim(),
        model: $('suModel').value.trim()
    };
    if (details.name.length < 2) return message('Please give your name.', 'error');
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(details.email)) return message('Please give a valid email address.', 'error');
    if (!details.os) return message('Is your phone an iPhone or Android?', 'error');
    if (!details.osVersion) return message('Which system version is your phone on?', 'error');
    if (!details.brand) return message('Which brand is your phone?', 'error');
    $('suSubmit').disabled = true;
    message('Signing up…');
    try {
        await feedback('tester.signUp', details);
        $('suThanksEmail').textContent = details.email;
        $('signupForm').hidden = true;
        $('suThanks').hidden = false;
        window.scrollTo(0, 0);
    } catch (error) {
        message(error.message || 'Could not sign up: please try again.', 'error');
    } finally {
        $('suSubmit').disabled = false;
    }
});
