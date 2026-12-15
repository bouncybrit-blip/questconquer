/**
 * The Profile tab, and the profile card shown when a player's name is tapped.
 *
 * - Public profile: about me and pronouns. Anyone signed in sees them (checked by the server).
 * - Account details the game needs (email, verified, real name, sign-in method): stored encrypted
 *   with the game's key; an ⓘ box says who can see them and when.
 * - Private details (identity PRIVATE_FIELDS): encrypted on this device with the player's
 *   passphrase. Each is kept to themselves, shared with their teammates (encrypted for each
 *   teammate), or shared with all players (public). Organisers see only which ones exist.
 *   Passkeys (in a browser, where it supports them) can unlock them too, and replace a forgotten
 *   passphrase (identity vault-passkey.js).
 * - Location privacy: privacy zones (land claimed inside counts but is never shown to others) and
 *   who sees by name that the player is out now (identity privacy.js).
 */

import { tapestryHtml } from './patches-view.js';
import { PUBLIC_FIELDS, PRIVATE_FIELDS, SHARE_LEVELS, SHARE_LABELS, ageFrom, displayName, MAX_ZONES, ZONE_RADIUS_M } from '@questconquer/identity';

const $ = id => document.getElementById(id);

function escapeHtml(text) {
    const div = document.createElement('div');
    div.textContent = text == null ? '' : String(text);
    return div.innerHTML;
}

const PROVIDERS = { 'google.com': 'Google', 'apple.com': 'Apple', password: 'Email and password' };

/**
 * @param {Object} ctx
 *   identity: the identity client
 *   isNative(): in the phone apps (passkeys for private details: the live game's iPhone app on iOS 18
 *   or later, otherwise browser-only)
 *   userId(), players() { uid: player }, teamOf(uid)
 *   drawZone() → { lat, lng, radiusM } | null, zonesChanged(zones)   for privacy zones on the map
 *   patchesOf(ownerType, id) → [patch]   for the player card
 */
// Sizes offered for a zone where you are now (drawn zones can be any size in the range)
const ZONE_SIZES = [100, 150, 200, 250, 300, 400, 500].filter(r => r >= ZONE_RADIUS_M.min && r <= ZONE_RADIUS_M.max);

export function startProfile(ctx) {
    const { identity } = ctx;
    let state = { set: false, unlocked: false, present: [], shares: {}, passkeys: [] };
    let passkeySupport = null;   // 'yes' | 'no' | 'maybe', once checked
    let passkeyPass = null;      // the passphrase, checked, between "Continue" and "Create the passkey"
    let passkeysOpen = false;    // keep the passkeys section open across redraws
    let fields = {};
    let shares = {};
    let fromTeam = {};         // ownerId -> values shared with this player
    let waitingFor = [];       // teammates who can't receive shares yet
    let lastTeamSync = '';

    const me = () => ctx.userId();
    const teammatesOf = uid => {
        const team = ctx.teamOf(uid);
        return team ? Object.keys(ctx.players()).filter(id => id !== uid && ctx.teamOf(id) === team) : [];
    };
    const name = id => displayName(ctx.players()[id], id);
    const message = (text, type = '') => { const el = $('profileMessage'); el.textContent = text; el.className = `message ${type}`; };
    const verifyMessage = (text, type = '') => { const el = $('verifyEmailMessage') || $('profileMessage'); el.textContent = text; el.className = `message ${type}`; };
    const vaultMessage = (text, type = '') => { const el = $('vaultMessage'); if (el) { el.textContent = text; el.className = `message ${type}`; } };

    // --- Rendering ---

    function renderPublic() {
        const p = ctx.players()[me()] || {};
        $('profilePublic').innerHTML = `
            <div class="profile-row"><span>Nickname</span><b>${escapeHtml(p.name || '(not set: choose one on Play)')}</b></div>
            ${PUBLIC_FIELDS.map(f => `
                <label class="field">${escapeHtml(f.label)}
                    ${f.type === 'textarea'
                        ? `<textarea id="pub-${f.key}" maxlength="${f.max}" rows="3">${escapeHtml(p[f.key] || '')}</textarea>`
                        : `<input type="text" id="pub-${f.key}" maxlength="${f.max}" value="${escapeHtml(p[f.key] || '')}" />`}
                </label>`).join('')}
            <button type="button" class="small finish" id="savePublicBtn">Save public profile</button>`;
    }

    function renderAccount() {
        const user = identity.currentUser();
        const providers = user ? user.providerData.map(d => PROVIDERS[d.providerId] || d.providerId) : [];
        const rows = [
            ['Email', user && user.email],
            ['Email verified', user ? (user.emailVerified ? 'Yes' : 'No') : null],
            ['Real name', user && user.displayName],
            ['Sign-in method', providers.join(', ')]
        ];
        // An email account whose link hasn't been used: send it (again), and check once it has
        const canVerify = user && !user.emailVerified && user.providerData.some(d => d.providerId === 'password');
        $('profileAccount').innerHTML = rows.map(([label, value]) =>
            `<div class="profile-row"><span>${escapeHtml(label)}</span><span>${escapeHtml(value || '-')} <small class="lock" title="Encrypted with the game's key">🔒</small></span></div>`).join('')
            + (canVerify ? `
            <div class="profile-verify">
                <button type="button" class="small" id="verifyEmailSendBtn">Send the verification email</button>
                <button type="button" class="small secondary" id="verifyEmailCheckBtn">I've verified</button>
                <div id="verifyEmailMessage" class="message"></div>
            </div>` : '');
    }

    function shareSelect(key) {
        const level = shares[key] || 'private';
        return `<select id="share-${key}" aria-label="Who can see it">${SHARE_LEVELS.map(l => `<option value="${l}" ${l === level ? 'selected' : ''}>${escapeHtml(SHARE_LABELS[l])}</option>`).join('')}</select>`;
    }

    function input(f) {
        const value = fields[f.key] || '';
        if (f.type === 'textarea') return `<textarea id="priv-${f.key}" maxlength="${f.max}" rows="2">${escapeHtml(value)}</textarea>`;
        if (f.key === 'age' && ageFrom(fields.dateOfBirth) != null) return `<input type="text" id="priv-age" value="${ageFrom(fields.dateOfBirth)}" disabled title="${escapeHtml(f.hint)}" />`;
        return `<input type="${f.type === 'number' ? 'number' : f.type}" id="priv-${f.key}" maxlength="${f.max}" value="${escapeHtml(value)}" ${f.type === 'number' ? 'min="0" max="129"' : ''} />`;
    }

    function renderPrivate() {
        const box = $('profilePrivate');
        if (!state.set) {
            box.innerHTML = `
                <p class="quest-meta">Set a passphrase to keep private details. They're encrypted on this device: nobody else can read them, not the organisers and not the game's server, unless you choose to share them.</p>
                <input type="password" id="vaultPass" placeholder="Passphrase (8 or more characters)" autocomplete="new-password" />
                <input type="password" id="vaultPass2" placeholder="The same passphrase again" autocomplete="new-password" />
                <button type="button" class="small finish" id="vaultCreateBtn">Set up private details</button>
                <div id="vaultMessage" class="message"></div>`;
            return;
        }
        if (!state.unlocked) {
            box.innerHTML = `
                <p class="quest-meta">Your private details are locked on this device.${state.present.length ? ` You've added ${state.present.length}.` : ''}</p>
                <input type="password" id="vaultPass" placeholder="Your passphrase" autocomplete="current-password" />
                <label class="check"><input type="checkbox" id="vaultRemember" checked /> Keep unlocked on this device</label>
                <button type="button" class="small finish" id="vaultUnlockBtn">Unlock</button>
                ${canUsePasskey() ? '<button type="button" class="small secondary" id="vaultPasskeyUnlockBtn">Unlock with a passkey</button>' : ''}
                <details class="vault-recover">
                    <summary>Forgotten your passphrase?</summary>
                    <input type="text" id="vaultCode" placeholder="Recovery code (XXXXX-XXXXX-…)" autocomplete="off" />
                    <input type="password" id="vaultNewPass" placeholder="New passphrase" autocomplete="new-password" />
                    <button type="button" class="small secondary" id="vaultRecoverBtn">Use recovery code</button>
                    ${canUsePasskey() ? '<button type="button" class="small secondary" id="vaultPasskeyRecoverBtn">Use a passkey instead</button>' : ''}
                </details>
                <div id="vaultMessage" class="message"></div>`;
            return;
        }
        box.innerHTML = `
            <p class="quest-meta">Encrypted on this device. Organisers can see which details you've filled in, never what they say. Choose who else can see each one.</p>
            ${PRIVATE_FIELDS.map(f => `
                <div class="private-field">
                    <label class="field">${escapeHtml(f.label)}${input(f)}</label>
                    ${shareSelect(f.key)}
                </div>`).join('')}
            ${waitingFor.length ? `<div class="team-note">Not shared yet with ${waitingFor.map(id => escapeHtml(name(id))).join(', ')}: they need to set up private details first.</div>` : ''}
            <button type="button" class="small finish" id="vaultSaveBtn">Save private details</button>
            <button type="button" class="small secondary" id="vaultLockBtn">Lock</button>
            <div id="vaultMessage" class="message"></div>
            ${passkeysHtml()}`;
    }

    // Has a passkey for these details, and this browser may be able to use it
    const canUsePasskey = () => state.passkeys.length > 0 && passkeySupport !== 'no';

    function passkeysHtml() {
        const list = state.passkeys.map((p, i) => `
            <div class="team-row">
                <span><b>${escapeHtml(p.label || 'Passkey')}</b><br><small>Added ${p.createdAt ? new Date(p.createdAt).toLocaleDateString() : ''}</small></span>
                <span><button type="button" class="small cancel" id="vaultPasskeyRemove${i}" data-passkey-id="${escapeHtml(p.id)}">Remove</button></span>
            </div>`).join('');
        let add;
        if (passkeySupport === 'no') {
            add = ctx.isNative && ctx.isNative()
                ? '<p class="quest-meta">Passkeys for private details work in the browser version of the game, and in the Patch Quest iPhone app on iOS 18 or later.</p>'
                : '<p class="quest-meta">This browser can\'t use passkeys for private details. Try a recent phone, or Chrome, Safari, Edge or Firefox.</p>';
        } else if (passkeyPass) {
            add = `<p class="quest-meta">Passphrase checked. Your device will ask you to make the passkey (with your fingerprint, face or screen lock).</p>
                <button type="button" class="small finish" id="vaultPasskeyAddBtn">Create the passkey</button>
                <button type="button" class="small secondary" id="vaultPasskeyCancelBtn">Cancel</button>`;
        } else {
            add = `<input type="password" id="vaultPasskeyPass" placeholder="Your passphrase, to add a passkey" autocomplete="current-password" />
                <button type="button" class="small secondary" id="vaultPasskeyCheckBtn">Add a passkey</button>`;
        }
        return `
            <details class="vault-recover" id="vaultPasskeys" ${passkeysOpen ? 'open' : ''}>
                <summary>Passkeys${state.passkeys.length ? ` (${state.passkeys.length})` : ''}: unlock without your passphrase</summary>
                <p class="vault-note">A passkey unlocks your private details with your fingerprint, face or screen lock, and lets you
                    choose a new passphrase if you forget yours. It works only on this website, on devices where you have it
                    (a passkey saved in iCloud Keychain or Google Password Manager reaches your other devices, and comes
                    back on a new phone). The game's server never gets anything that could open your details. Anyone who
                    can unlock your phone or your Apple or Google account could use it too.</p>
                ${list}
                ${add}
            </details>`;
    }

    // What the password manager shows for the passkey, and what this page lists
    function passkeyLabel() {
        const ua = navigator.userAgent;
        const device = /iPhone/.test(ua) ? 'iPhone' : /iPad/.test(ua) ? 'iPad' : /Android/.test(ua) ? 'Android'
            : /Macintosh/.test(ua) ? 'Mac' : /Windows/.test(ua) ? 'Windows' : /CrOS/.test(ua) ? 'Chromebook' : /Linux/.test(ua) ? 'Linux' : 'this device';
        const browser = /Edg\//.test(ua) ? 'Edge' : /Firefox\//.test(ua) ? 'Firefox' : /Chrome\//.test(ua) ? 'Chrome' : /Safari\//.test(ua) ? 'Safari' : '';
        return browser ? `${browser} on ${device}` : device;
    }

    function renderFromTeam() {
        const box = $('profileFromTeam');
        const entries = Object.entries(fromTeam).filter(([, values]) => Object.keys(values).length);
        box.innerHTML = !ctx.teamOf(me())
            ? '<div class="quest-meta">Join a team to see what teammates share with you.</div>'
            : !state.unlocked
                ? '<div class="quest-meta">Unlock your private details to see what teammates share with you.</div>'
                : entries.length
                    ? entries.map(([owner, values]) => `<div class="team-note"><b>${escapeHtml(name(owner))}</b>: ${valuesText(values)}</div>`).join('')
                    : '<div class="quest-meta">Nothing shared with you yet.</div>';
    }

    const valuesText = values => Object.entries(values)
        .map(([key, value]) => `${escapeHtml((PRIVATE_FIELDS.find(f => f.key === key) || { label: key }).label)}: ${escapeHtml(value)}`).join(' · ');

    // --- Location privacy ---

    const VISIBILITY_LABELS = { nobody: 'Nobody (others just see how many are out)', team: 'My teammates', everyone: 'All players' };
    let zones = [];

    function renderLocation() {
        const p = ctx.players()[me()] || {};
        const visibility = p.questingVisibility || 'nobody';
        $('profileLocation').innerHTML = `
            <label class="field">Who sees by name that you're out now
                <select id="questingVisibility">${Object.entries(VISIBILITY_LABELS).map(([v, label]) =>
                    `<option value="${v}" ${v === visibility ? 'selected' : ''}>${escapeHtml(label)}</option>`).join('')}</select>
            </label>
            <p class="quest-meta">Privacy zones: land you claim inside one (e.g. around home or work) counts for you and your team,
                but nobody else ever sees it on the map (rivals can still take it, as they can any land). Land is also hidden for 50 to 150 m beyond the zone's edge, a
                distance that varies around it, so the map doesn't show its circle or where you went in and out. Only you can see your zones. The way to your first loop
                and back from your last is never claimed, so your land doesn't lead home. Land you claimed in a
                zone before you set it stays on the map.</p>
            ${zones.map((z, i) => `
                <div class="team-row">
                    <span><b>${escapeHtml(z.label || `Zone ${i + 1}`)}</b><br><small>${z.radiusM} m around ${z.lat.toFixed(4)}, ${z.lng.toFixed(4)}</small></span>
                    <span><button type="button" class="small cancel" data-zone-remove="${i}">Remove</button></span>
                </div>`).join('') || '<div class="quest-meta">No privacy zones yet.</div>'}
            ${zones.length < MAX_ZONES ? `
                <div class="zone-add">
                    <input type="text" id="zoneLabel" maxlength="40" placeholder="Name (e.g. Home), only you see it" />
                    <button type="button" class="small secondary" id="zoneMapBtn">Draw it on the map</button>
                    <select id="zoneRadius" aria-label="Size">${ZONE_SIZES.map(r => `<option value="${r}" ${r === 200 ? 'selected' : ''}>${r} m around</option>`).join('')}</select>
                    <button type="button" class="small secondary" id="zoneHereBtn">Add where I am now</button>
                </div>` : ''}
            <div id="zoneMessage" class="message"></div>`;
    }

    async function loadZones() {
        try {
            zones = await identity.privacy.zones();
        } catch (error) {
            zones = [];
        }
        renderLocation();
    }

    async function saveZones(next) {
        zones = await identity.privacy.setZones(next);
        ctx.zonesChanged(zones);
        renderLocation();
    }

    const here = () => new Promise((resolve, reject) => navigator.geolocation.getCurrentPosition(
        pos => resolve({ lat: pos.coords.latitude, lng: pos.coords.longitude }),
        () => reject(new Error('Couldn\'t get your location: allow location access, or use the middle of the map')),
        { enableHighAccuracy: true, timeout: 15000 }
    ));

    $('profileLocation').addEventListener('change', async (e) => {
        if (e.target.id !== 'questingVisibility') return;
        try {
            await identity.presence.setVisibility(e.target.value);
            message('Saved: who sees you\'re out now.', 'success');
        } catch (error) {
            message(error.message, 'error');
        }
    });

    $('profileLocation').addEventListener('click', async (e) => {
        const remove = e.target.closest('[data-zone-remove]');
        const button = e.target.closest('button');
        if (!button) return;
        e.stopPropagation();   // the Profile tab's own button handler isn't for these
        const zoneMessage = (text, type = '') => { const el = $('zoneMessage'); if (el) { el.textContent = text; el.className = `message ${type}`; } };
        button.disabled = true;
        try {
            if (remove) {
                if (!confirm('Remove this privacy zone? Land you claim there from now on will be shown on the map (your private land so far stays private).')) return;
                await saveZones(zones.filter((z, i) => i !== Number(remove.dataset.zoneRemove)));
            } else if (button.id === 'zoneHereBtn' || button.id === 'zoneMapBtn') {
                const label = $('zoneLabel').value;
                let zone;
                if (button.id === 'zoneHereBtn') {
                    zoneMessage('Finding where you are…');
                    zone = { ...(await here()), radiusM: Number($('zoneRadius').value) };
                } else {
                    zoneMessage('');
                    zone = await ctx.drawZone();
                    if (!zone) return;
                }
                await saveZones([...zones, { ...zone, label }]);
                zoneMessage('Privacy zone added.', 'success');
            }
        } catch (error) {
            zoneMessage(error.message, 'error');
        } finally {
            button.disabled = false;
        }
    });

    // --- Devices ---

    const PLATFORM_NAMES = { 'ios-app': 'iPhone app', 'android-app': 'Android app', browser: 'Web browser' };
    let devices = [];
    let thisDevice = null;

    function renderDevices() {
        const box = $('profileDevices');
        box.innerHTML = devices.length ? devices.map(d => `
            <div class="team-row">
                <span><b>${escapeHtml(d.name || PLATFORM_NAMES[d.platform] || 'Device')}</b>${d.deviceId === thisDevice ? ' <small>(this device)</small>' : ''}${d.retiredAt ? ' <small>(retired)</small>' : ''}
                    <br><small>${escapeHtml(PLATFORM_NAMES[d.platform] || d.platform || '')} · first used ${escapeHtml(new Date(d.firstSeenAt).toLocaleDateString())} · last used ${escapeHtml(new Date(d.lastSeenAt).toLocaleDateString())}</small></span>
                <span>
                    <button type="button" class="small secondary" data-device-rename="${escapeHtml(d.deviceId)}">Rename</button>
                    ${d.retiredAt ? '' : `<button type="button" class="small cancel" data-device-retire="${escapeHtml(d.deviceId)}">Retire</button>`}
                </span>
            </div>`).join('')
            : '<div class="quest-meta">This device can\'t keep a signing key (e.g. a private window), so its activities are recorded as unsigned.</div>';
    }

    async function loadDevices() {
        try {
            [devices, thisDevice] = await Promise.all([identity.device.list(), identity.device.currentId()]);
        } catch (error) {
            devices = [];
        }
        renderDevices();
    }

    $('profileDevices').addEventListener('click', async (e) => {
        const rename = e.target.closest('[data-device-rename]');
        const retire = e.target.closest('[data-device-retire]');
        try {
            if (rename) {
                const name = prompt('Name this device (e.g. "My phone"):');
                if (name === null) return;
                await identity.device.rename(rename.dataset.deviceRename, name);
            } else if (retire) {
                if (!confirm('Retire this device? Its past activities keep their record. If you use it again, it\'s added back.')) return;
                await identity.device.retire(retire.dataset.deviceRetire);
            } else {
                return;
            }
            await loadDevices();
        } catch (error) {
            message(error.message, 'error');
        }
    });

    function render() {
        if (!me()) return;
        renderPublic();
        renderAccount();
        renderPrivate();
        renderLocation();
        renderDevices();
        renderFromTeam();
    }

    async function refresh() {
        const uid = me();
        if (!uid) return;
        loadDevices();
        loadZones();
        try {
            state = await identity.privateProfile.status(uid);
            if (passkeySupport === null) passkeySupport = await identity.privateProfile.passkeys.support().catch(() => 'no');
            if (state.unlocked) {
                ({ fields, shares } = await identity.privateProfile.load(uid));
                fromTeam = (await identity.privateProfile.fromTeammates(uid, ctx.teamOf(uid))) || {};
            } else {
                fields = {};
                shares = {};
                fromTeam = {};
            }
        } catch (error) {
            console.error('Failed to load private details:', error);
        }
        render();
    }

    // --- Actions ---

    function readPrivateForm() {
        const values = {};
        const levels = {};
        for (const f of PRIVATE_FIELDS) {
            const el = $(`priv-${f.key}`);
            values[f.key] = el && !el.disabled ? el.value : (f.key === 'age' ? '' : fields[f.key]);
            levels[f.key] = $(`share-${f.key}`).value;
        }
        return { values, levels };
    }

    async function syncTeam() {
        const uid = me();
        const result = await identity.privateProfile.syncTeam(uid, { teamId: ctx.teamOf(uid), teammateIds: teammatesOf(uid) });
        waitingFor = result.waitingFor || [];
    }

    $('tab-profile').addEventListener('click', async (e) => {
        const button = e.target.closest('button');
        // Only this page's own buttons (Delete my account has its own handler in app.js)
        if (!button || !/^(savePublicBtn|vault|accountInfoBtn|verifyEmail)/.test(button.id)) return;
        const uid = me();
        button.disabled = true;
        try {
            if (button.id === 'verifyEmailSendBtn') {
                try {
                    await identity.signIn.sendVerification();
                    verifyMessage(`Sent to ${identity.currentUser().email}: check your email, including spam, then come back and press I've verified.`, 'success');
                } catch (error) {
                    verifyMessage(error.code === 'auth/too-many-requests' ? 'Sent recently: please wait a few minutes.' : error.message, 'error');
                }
            } else if (button.id === 'verifyEmailCheckBtn') {
                await identity.signIn.refreshVerification();
                renderAccount();
                if (identity.currentUser().emailVerified) {
                    $('verifyBanner').hidden = true;
                    verifyMessage('Email verified: you can now claim land, join a team and enter quests.', 'success');
                } else {
                    verifyMessage('Not verified yet: use the link in the email first.', 'error');
                }
            } else if (button.id === 'savePublicBtn') {
                const payload = {};
                for (const f of PUBLIC_FIELDS) payload[f.key] = $(`pub-${f.key}`).value;
                await identity.setPublicProfile(payload);
                message('Public profile saved.', 'success');
            } else if (button.id === 'vaultCreateBtn') {
                if ($('vaultPass').value !== $('vaultPass2').value) throw new Error('The two passphrases don\'t match');
                vaultMessage('Setting up…');
                const { recoveryCode } = await identity.privateProfile.create(uid, $('vaultPass').value);
                showRecoveryCode(recoveryCode);
                await refresh();
            } else if (button.id === 'vaultUnlockBtn') {
                vaultMessage('Unlocking…');
                await identity.privateProfile.unlock(uid, $('vaultPass').value, { remember: $('vaultRemember').checked });
                await syncTeam();
                await refresh();
            } else if (button.id === 'vaultRecoverBtn') {
                vaultMessage('Checking the code…');
                await identity.privateProfile.recover(uid, $('vaultCode').value, $('vaultNewPass').value);
                await syncTeam();
                await refresh();
                message('Unlocked, with your new passphrase.', 'success');
            } else if (button.id === 'vaultPasskeyUnlockBtn') {
                vaultMessage('Waiting for your passkey…');
                await identity.privateProfile.passkeys.unlock(uid, { remember: $('vaultRemember').checked });
                await syncTeam();
                await refresh();
            } else if (button.id === 'vaultPasskeyRecoverBtn') {
                const newPass = $('vaultNewPass').value;
                if (newPass.length < 8) throw new Error('Type a new passphrase (8 or more characters) first');
                vaultMessage('Waiting for your passkey…');
                await identity.privateProfile.passkeys.recover(uid, newPass);
                await syncTeam();
                await refresh();
                message('Unlocked, with your new passphrase.', 'success');
            } else if (button.id === 'vaultPasskeyCheckBtn') {
                passkeysOpen = true;
                const pass = $('vaultPasskeyPass').value;
                vaultMessage('Checking your passphrase…');
                await identity.privateProfile.passkeys.checkPassphrase(uid, pass);
                passkeyPass = pass;
                vaultMessage('');
                renderPrivate();
            } else if (button.id === 'vaultPasskeyAddBtn') {
                passkeysOpen = true;
                const pass = passkeyPass;
                vaultMessage('Waiting for your device…');
                try {
                    const nickname = (ctx.players()[uid] || {}).name;
                    await identity.privateProfile.passkeys.add(uid, pass, { name: nickname ? `Private details (${nickname})` : 'Private details', label: passkeyLabel() });
                } finally {
                    passkeyPass = null;
                }
                await refresh();
                vaultMessage('Passkey added.', 'success');
            } else if (button.id === 'vaultPasskeyCancelBtn') {
                passkeyPass = null;
                renderPrivate();
            } else if (button.id.startsWith('vaultPasskeyRemove')) {
                passkeysOpen = true;
                if (!confirm('Remove this passkey? It will no longer unlock your private details. You can also delete it from your password manager.')) return;
                await identity.privateProfile.passkeys.remove(uid, button.dataset.passkeyId);
                await refresh();
                vaultMessage('Passkey removed.', 'success');
            } else if (button.id === 'vaultSaveBtn') {
                const { values, levels } = readPrivateForm();
                vaultMessage('Saving…');
                const result = await identity.privateProfile.save(uid, values, levels, { teamId: ctx.teamOf(uid), teammateIds: teammatesOf(uid) });
                waitingFor = result.waitingFor || [];
                await refresh();
                vaultMessage('Saved.', 'success');
            } else if (button.id === 'vaultLockBtn') {
                passkeyPass = null;
                await identity.privateProfile.lock(uid);
                await refresh();
            } else if (button.id === 'accountInfoBtn') {
                $('accountInfoDialog').showModal();
            }
        } catch (error) {
            const text = error.message === 'That doesn\'t match' ? 'That passphrase (or code) doesn\'t match.' : error.message;
            if (button.id.startsWith('vault')) vaultMessage(text, 'error');
            else message(text, 'error');
        } finally {
            button.disabled = false;
        }
    });

    function showRecoveryCode(code) {
        $('recoveryCodeText').textContent = code;
        $('recoverySaved').checked = false;
        $('recoveryCloseBtn').disabled = true;
        $('recoveryDialog').showModal();
    }
    $('recoverySaved').addEventListener('change', (e) => { $('recoveryCloseBtn').disabled = !e.target.checked; });
    $('recoveryCloseBtn').addEventListener('click', () => $('recoveryDialog').close());
    $('recoveryDialog').addEventListener('cancel', e => e.preventDefault());   // only once they've ticked the box
    $('accountInfoCloseBtn').addEventListener('click', () => $('accountInfoDialog').close());

    // --- Player cards ---

    async function showPlayerCard(uid) {
        const p = ctx.players()[uid] || {};
        const team = ctx.teamOf(uid);
        const mine = me();
        let teamValues = null;
        if (uid !== mine && team && team === ctx.teamOf(mine) && state.unlocked) {
            fromTeam = (await identity.privateProfile.fromTeammates(mine, team)) || fromTeam;
            teamValues = fromTeam[uid] || null;
        }
        const shared = p.shared || {};
        $('playerCardBody').innerHTML = `
            <h3>${escapeHtml(name(uid))}${p.pronouns ? ` <small>(${escapeHtml(p.pronouns)})</small>` : ''}</h3>
            ${p.description ? `<p>${escapeHtml(p.description)}</p>` : '<p class="quest-meta">No description yet.</p>'}
            ${Object.keys(shared).length ? `<div class="team-note">${valuesText(shared)}</div>` : ''}
            ${teamValues ? `<div class="team-note"><small>Shared with teammates:</small><br>${valuesText(teamValues)}</div>` : ''}
            ${uid !== mine && team && team === ctx.teamOf(mine) && !state.unlocked ? '<div class="quest-meta">Unlock your private details (Profile) to see what they share with teammates.</div>' : ''}
            <h4>Tapestry</h4>
            ${tapestryHtml(ctx.patchesOf('player', uid))}`;
        $('playerCard').showModal();
    }
    $('playerCardCloseBtn').addEventListener('click', () => $('playerCard').close());

    // The team changed (someone joined or left): re-encrypt what's shared with teammates
    function teamChanged() {
        const uid = me();
        if (!uid || !state.unlocked) return;
        const signature = `${ctx.teamOf(uid)}:${teammatesOf(uid).sort().join(',')}`;
        if (signature === lastTeamSync) return;
        lastTeamSync = signature;
        syncTeam().then(renderPrivate).catch(error => console.error('Failed to share with teammates:', error));
    }

    return { refresh, render, showPlayerCard, teamChanged };
}
