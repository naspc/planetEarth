import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { createEarth } from './earth.js';
import getStarfield, { createSun } from './stars.js';
import { createMarkers, formatPopulation } from './markers.js';

// ============================================================================
// RENDERER, SCENE, CAMERA
// ============================================================================
const canvas = document.getElementById('display-canvas');
const renderer = new THREE.WebGLRenderer({ canvas, antialias: true, powerPreference: 'high-performance' });
// Capped at 1.5: full Retina resolution costs ~1.8x the pixels for little visible gain.
const MAX_PIXEL_RATIO = 1.5;
renderer.setPixelRatio(Math.min(window.devicePixelRatio, MAX_PIXEL_RATIO));
renderer.setSize(window.innerWidth, window.innerHeight);
renderer.toneMapping = THREE.ACESFilmicToneMapping;
renderer.toneMappingExposure = 1.05;
// outputColorSpace stays at its sRGB default (it was set to linear before, which washed out every colour)

const scene = new THREE.Scene();

const camera = new THREE.PerspectiveCamera(40, window.innerWidth / window.innerHeight, 0.05, 2000);
// Distance at which the whole planet (plus a little margin) fits on screen.
// On a tall phone the width is the limit, so the camera has to sit farther back.
function fitDistance(margin = 1.1) {
    const vFov = THREE.MathUtils.degToRad(camera.fov);
    const hFov = 2 * Math.atan(Math.tan(vFov / 2) * camera.aspect);
    return (1.5 * margin) / Math.sin(Math.min(vFov, hFov) / 2);
}
const INTRO_DISTANCE = Math.max(16, fitDistance() * 3);
camera.position.set(0, 0.6, INTRO_DISTANCE);

const controls = new OrbitControls(camera, renderer.domElement);
controls.enableDamping = true;
controls.dampingFactor = 0.06;
controls.enablePan = false;
controls.rotateSpeed = 0.45;
controls.zoomSpeed = 0.6;
controls.minDistance = 2.1;
controls.maxDistance = 20;

// ============================================================================
// SUN, EARTH, STARS
// ============================================================================
// Sun direction in world space. It is fixed, so the planet turns through day and night.
const sunDir = new THREE.Vector3(-0.85, 0.22, 0.48).normalize();

const loader = new THREE.TextureLoader();
const earth = createEarth({ loader, renderer, sunDir });
scene.add(earth.object);

const stars = getStarfield({ numStars: 4000, radius: 600, renderer });
scene.add(stars);
scene.add(createSun(sunDir, 500));


// ============================================================================
// POPULATION DOTS
// ============================================================================
const markers = createMarkers();
earth.spin.add(markers.mesh);

// Debug handle for local development only. import.meta.env exists only under Vite,
// so the optional chaining keeps this from crashing on GitHub Pages.
if (import.meta.env?.DEV) window.__planet = { scene, camera, renderer, earth, markers, controls };

// ============================================================================
// UI: tooltip and info panel
// ============================================================================
const tooltip = document.getElementById('tooltip');
const panel = document.getElementById('info-panel');
const hint = document.getElementById('hint');

function describe(e) {
    const rank = e.rank ? `#${e.rank} of ${markers.rankTotal} by population` : 'Highlighted place';
    const share = e.share >= 0.001 ? `${(e.share * 100).toFixed(1)}% of humanity` : `${(e.share * 100).toFixed(3)}% of humanity`;
    return { rank, share };
}

function showTooltip(e) {
    tooltip.innerHTML = `<strong>${e.name}</strong><span>${formatPopulation(e.population)} people</span>`;
    tooltip.classList.add('visible');
}

function showPanel(e) {
    const { rank, share } = describe(e);
    panel.innerHTML = `
        <div class="label">${e.favorite ? '★ ' : ''}${rank}</div>
        <h2>${e.name}</h2>
        <div class="pop">${formatPopulation(e.population)}</div>
        <div class="bar"><span style="width:${Math.max(0.6, Math.min(100, e.share * 100 * 5.5))}%"></span></div>
        <div class="meta">${share} · ${Math.abs(e.lat).toFixed(1)}°${e.lat >= 0 ? 'N' : 'S'}, ${Math.abs(e.lng).toFixed(1)}°${e.lng >= 0 ? 'E' : 'W'}</div>
        <div class="close">Tap empty space to close</div>`;
    panel.classList.add('visible');
    hint.classList.remove('visible');
}

// ============================================================================
// INPUT
// ============================================================================
const pointer = { x: 0, y: 0, inside: false };
const viewport = { width: window.innerWidth, height: window.innerHeight };
let hovered = -1;
let selected = -1;
let downAt = null;

canvas.addEventListener('pointermove', (ev) => {
    pointer.x = ev.clientX;
    pointer.y = ev.clientY;
    pointer.inside = true;
    tooltip.style.transform = `translate(${ev.clientX + 16}px, ${ev.clientY + 16}px)`;
});
canvas.addEventListener('pointerleave', () => (pointer.inside = false));
canvas.addEventListener('pointerdown', (ev) => (downAt = { x: ev.clientX, y: ev.clientY }));
canvas.addEventListener('pointerup', (ev) => {
    if (!downAt) return;
    const moved = Math.hypot(ev.clientX - downAt.x, ev.clientY - downAt.y);
    downAt = null;
    if (moved > 8) return; // that was a drag, not a click
    // Touch screens have no hover, so pick right at the tap, with a
    // finger-sized hit radius.
    const isTouch = ev.pointerType !== 'mouse';
    const hit = isTouch
        ? markers.pick({ x: ev.clientX, y: ev.clientY, inside: true }, camera, viewport, 26)
        : hovered;
    if (hit >= 0) select(hit);
    else deselect();
});
window.addEventListener('keydown', (ev) => {
    if (ev.key === 'Escape') deselect();
});

// ============================================================================
// CAMERA FLIGHTS
// ============================================================================
let flight = null;

function flyTo(direction, distance, duration = 1.6) {
    const from = camera.position.clone();
    const fromDir = from.clone().normalize();
    const toDir = direction.clone().normalize();
    flight = {
        fromDir,
        rotation: new THREE.Quaternion().setFromUnitVectors(fromDir, toDir),
        fromDist: from.length(),
        toDist: distance,
        t: 0,
        duration,
    };
    controls.enabled = false;
}

const easeInOut = (t) => (t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2);
const identity = new THREE.Quaternion();
const stepQ = new THREE.Quaternion();

function updateFlight(dt) {
    if (!flight) return;
    flight.t = Math.min(1, flight.t + dt / flight.duration);
    const e = easeInOut(flight.t);
    stepQ.slerpQuaternions(identity, flight.rotation, e);
    camera.position
        .copy(flight.fromDir)
        .applyQuaternion(stepQ)
        .multiplyScalar(THREE.MathUtils.lerp(flight.fromDist, flight.toDist, e));
    camera.lookAt(0, 0, 0);
    if (flight.t >= 1) {
        flight = null;
        controls.enabled = true;
    }
}

function select(index) {
    selected = index;
    showPanel(markers.entries[index]);
    const target = markers.worldPositionOf(index);
    // Keep roughly the current zoom, but come in closer if we're far out.
    flyTo(target, Math.min(camera.position.length(), fitDistance() * 0.75), 1.4);
}

function deselect() {
    if (selected < 0) return;
    selected = -1;
    panel.classList.remove('visible');
}

// Fly in from deep space once the intro screen is dismissed.
let entered = false;
window.addEventListener('planet:enter', () => {
    if (entered) return;
    entered = true;
    flyTo(new THREE.Vector3(0.15, 0.25, 1), fitDistance(), 3.2);
    setTimeout(() => hint.classList.add('visible'), 3200);
    setTimeout(() => hint.classList.remove('visible'), 11000);
});

// ============================================================================
// ANIMATION LOOP
// ============================================================================
const timer = new THREE.Timer();
timer.connect(document);

const BASE_SPIN = 0.05; // radians per second
let spinSpeed = BASE_SPIN;

renderer.setAnimationLoop(() => {
    timer.update();
    const dt = Math.min(timer.getDelta(), 0.1);
    const time = timer.getElapsed();

    // Hovering or selecting a dot eases the spin to a stop so it stays under the cursor.
    const targetSpin = hovered >= 0 || selected >= 0 || flight ? 0 : BASE_SPIN;
    spinSpeed += (targetSpin - spinSpeed) * (1 - Math.exp(-dt * 4));
    earth.update(dt, spinSpeed);

    stars.material.uniforms.uTime.value = time;
    stars.rotation.y += dt * 0.002;

    updateFlight(dt);
    if (!flight) controls.update(dt);

    // Picking
    const hit = flight || !pointer.inside ? -1 : markers.pick(pointer, camera, viewport);
    if (hit !== hovered) {
        hovered = hit;
        canvas.style.cursor = hovered >= 0 ? 'pointer' : 'grab';
        if (hovered >= 0) showTooltip(markers.entries[hovered]);
        else tooltip.classList.remove('visible');
    }
    markers.update(dt, time, hovered, selected);

    renderer.render(scene, camera);
});

// ============================================================================
// RESIZE
// ============================================================================
window.addEventListener('resize', () => {
    viewport.width = window.innerWidth;
    viewport.height = window.innerHeight;
    camera.aspect = window.innerWidth / window.innerHeight;
    camera.updateProjectionMatrix();
    renderer.setPixelRatio(Math.min(window.devicePixelRatio, MAX_PIXEL_RATIO));
    renderer.setSize(window.innerWidth, window.innerHeight);
    stars.material.uniforms.uPixelRatio.value = renderer.getPixelRatio();
});
