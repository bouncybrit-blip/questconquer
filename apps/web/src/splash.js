/**
 * The opening splash (#splash in index.html): the Patch Quest intro (3 s, plays once), held on its
 * last picture, then faded into the map. Shown once per visit (sessionStorage), so a reload or
 * coming back from sign-in doesn't replay it; in the native apps every launch is a new visit.
 * A tap skips it. With reduced motion, the last picture is shown briefly instead.
 * The source animation is assets/patch-quest-intro.gif; public/splash/ holds the WebP made from it
 * (a third of the size) and its first and last frames.
 */

const INTRO_MS = 3000;   // the animation's length
const HOLD_MS = 700;     // time on the last picture before fading
const MAX_WAIT_MS = 6000;   // if the animation is slow to load, never hold the app up longer than this

const splash = document.getElementById('splash');

if (splash) {
    try { sessionStorage.setItem('pq.splashShown', '1'); } catch (error) { /* storage blocked: shown each load */ }
    const art = splash.querySelector('.splash-art');
    const reduced = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    let done = false;

    const leave = () => {
        if (done) return;
        done = true;
        splash.classList.add('leaving');
        setTimeout(() => splash.remove(), 650);
    };

    // The timer starts when the animation is ready to play, not when the page started loading
    const play = () => setTimeout(leave, reduced ? 1500 : INTRO_MS + HOLD_MS);
    if (reduced || art.complete) play();
    else {
        art.addEventListener('load', play, { once: true });
        art.addEventListener('error', leave, { once: true });
    }
    setTimeout(leave, MAX_WAIT_MS);
    splash.addEventListener('click', leave);
}
