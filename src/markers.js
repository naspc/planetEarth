import * as THREE from 'three';
import { countries, favorites, WORLD_POPULATION } from './countries.js';
import { EARTH_RADIUS, latLngToVector3 } from './earth.js';

const MAX_POP = 1.45e9;
const LIFT = EARTH_RADIUS * 1.0025; // just above the ground, under the clouds' visual layer

// Small → large population: teal → gold → hot coral.
const SMALL = new THREE.Color(0x4fe3ff);
const MID = new THREE.Color(0xffd166);
const LARGE = new THREE.Color(0xff5d73);
const FAVORITE = new THREE.Color(0xff2a2a);

function colorForPopulation(pop) {
    // ~100k → teal, ~10M → gold, 100M+ → coral (log scale)
    const t = THREE.MathUtils.clamp(Math.log10(pop / 1e5) / Math.log10(MAX_POP / 1e5), 0, 1);
    return t < 0.5
        ? SMALL.clone().lerp(MID, t / 0.5)
        : MID.clone().lerp(LARGE, (t - 0.5) / 0.5);
}

function radiusForPopulation(pop) {
    return 0.013 + 0.05 * Math.pow(pop / MAX_POP, 0.33);
}

export function formatPopulation(n) {
    if (n >= 1e9) return `${(n / 1e9).toFixed(2)} billion`;
    if (n >= 1e6) return `${(n / 1e6).toFixed(1)} million`;
    if (n >= 1e3) return `${Math.round(n / 1e3).toLocaleString()} thousand`;
    return Math.round(n).toLocaleString();
}

const vertexShader = /* glsl */ `
    attribute vec3 aColor;
    attribute float aHighlight;
    attribute float aFavorite;
    varying vec2 vUv;
    varying vec3 vColor;
    varying float vHighlight;
    varying float vFavorite;

    void main() {
        vUv = uv;
        vColor = aColor;
        vHighlight = aHighlight;
        vFavorite = aFavorite;
        gl_Position = projectionMatrix * modelViewMatrix * instanceMatrix * vec4(position, 1.0);
    }
`;

const fragmentShader = /* glsl */ `
    uniform float uTime;
    varying vec2 vUv;
    varying vec3 vColor;
    varying float vHighlight;
    varying float vFavorite;

    void main() {
        float d = length(vUv - 0.5) * 2.0;     // 0 centre → 1 edge
        // Solid coloured disc with a dark outline, so dots stand out
        // against both bright clouds and city lights.
        float disc = 1.0 - smoothstep(0.6, 0.7, d);
        float outline = smoothstep(0.58, 0.68, d) * (1.0 - smoothstep(0.86, 0.98, d));

        // Favourites gently pulse; the hovered/selected dot brightens.
        float pulse = 0.5 + 0.5 * sin(uTime * 3.0);
        float boost = 1.0 + vHighlight * 0.8 + vFavorite * pulse * 0.35;

        vec3 col = mix(vColor * boost, vec3(0.01, 0.02, 0.04), outline);
        float a = max(disc, outline * 0.7);
        if (a < 0.01) discard;
        gl_FragColor = vec4(col, a);
        // No tone mapping: keep the data colours true rather than filmic.
        #include <colorspace_fragment>
    }
`;

export function createMarkers() {
    // Merge favourites into the country list; cities become their own entries.
    const favNames = new Set(favorites.map((f) => f.name));
    const entries = countries.map(([name, lat, lng, population]) => ({
        name, lat, lng, population, favorite: favNames.has(name),
    }));
    for (const f of favorites) {
        if (f.lat !== undefined && !entries.some((e) => e.name === f.name)) {
            entries.push({ ...f, favorite: true });
        }
    }

    // Population rank among countries (favourite cities are not ranked).
    const ranked = entries.filter((e) => countries.some((c) => c[0] === e.name))
        .sort((a, b) => b.population - a.population);
    ranked.forEach((e, i) => (e.rank = i + 1));
    const rankTotal = ranked.length;

    const count = entries.length;
    const geometry = new THREE.CircleGeometry(1, 32);
    const colors = new Float32Array(count * 3);
    const highlight = new Float32Array(count);
    const favorite = new Float32Array(count);

    const material = new THREE.ShaderMaterial({
        uniforms: { uTime: { value: 0 } },
        vertexShader,
        fragmentShader,
        transparent: true,
        depthWrite: false,
    });

    const mesh = new THREE.InstancedMesh(geometry, material, count);
    mesh.renderOrder = 2;
    mesh.frustumCulled = false;

    const zAxis = new THREE.Vector3(0, 0, 1);
    const q = new THREE.Quaternion();
    const s = new THREE.Vector3();
    const m = new THREE.Matrix4();

    entries.forEach((e, i) => {
        e.normal = latLngToVector3(e.lat, e.lng, 1);
        e.position = e.normal.clone().multiplyScalar(LIFT);
        e.quaternion = new THREE.Quaternion().setFromUnitVectors(zAxis, e.normal);
        e.baseScale = e.favorite ? Math.max(radiusForPopulation(e.population), 0.02) : radiusForPopulation(e.population);
        e.scale = e.baseScale;
        e.share = e.population / WORLD_POPULATION;
        const c = e.favorite ? FAVORITE : colorForPopulation(e.population);
        colors.set([c.r, c.g, c.b], i * 3);
        favorite[i] = e.favorite ? 1 : 0;
        m.compose(e.position, e.quaternion, s.setScalar(e.scale));
        mesh.setMatrixAt(i, m);
    });

    geometry.setAttribute('aColor', new THREE.InstancedBufferAttribute(colors, 3));
    const highlightAttr = new THREE.InstancedBufferAttribute(highlight, 1);
    highlightAttr.setUsage(THREE.DynamicDrawUsage);
    geometry.setAttribute('aHighlight', highlightAttr);
    geometry.setAttribute('aFavorite', new THREE.InstancedBufferAttribute(favorite, 1));

    // ── Picking ────────────────────────────────────────────────────────────
    // Dots are tiny, so instead of raycasting their geometry we project each
    // centre to the screen and take the nearest one under the cursor that is
    // on the side of the planet facing the camera.
    const world = new THREE.Vector3();
    const worldNormal = new THREE.Vector3();
    const toCamera = new THREE.Vector3();
    const ndc = new THREE.Vector3();
    const normalMatrix = new THREE.Matrix3();

    function pick(pointer, camera, viewport, maxPixels = 14) {
        if (!pointer.inside) return -1;
        mesh.updateWorldMatrix(true, false);
        normalMatrix.getNormalMatrix(mesh.matrixWorld);
        let best = -1;
        let bestDist = maxPixels;
        const focal = viewport.height / (2 * Math.tan(THREE.MathUtils.degToRad(camera.fov) / 2));
        for (let i = 0; i < count; i++) {
            const e = entries[i];
            world.copy(e.position).applyMatrix4(mesh.matrixWorld);
            worldNormal.copy(e.normal).applyMatrix3(normalMatrix).normalize();
            toCamera.copy(camera.position).sub(world).normalize();
            if (worldNormal.dot(toCamera) < 0.15) continue; // behind the planet or on the limb
            ndc.copy(world).project(camera);
            const sx = (ndc.x * 0.5 + 0.5) * viewport.width;
            const sy = (-ndc.y * 0.5 + 0.5) * viewport.height;
            // Distance from the cursor to the dot's edge, in pixels.
            const radiusPx = (e.scale * focal) / camera.position.distanceTo(world);
            const d = Math.hypot(sx - pointer.x, sy - pointer.y) - radiusPx;
            if (d < bestDist) {
                bestDist = d;
                best = i;
            }
        }
        return best;
    }

    function worldPositionOf(index, target = new THREE.Vector3()) {
        mesh.updateWorldMatrix(true, false);
        return target.copy(entries[index].position).applyMatrix4(mesh.matrixWorld);
    }

    // Ease each dot's scale and glow toward its target state.
    function update(dt, time, hovered, selected) {
        material.uniforms.uTime.value = time;
        const k = 1 - Math.exp(-dt * 12);
        let dirty = false;
        for (let i = 0; i < count; i++) {
            const e = entries[i];
            const active = i === hovered || i === selected;
            const targetScale = e.baseScale * (active ? 1.6 : 1);
            const targetGlow = active ? 1 : 0;
            if (Math.abs(e.scale - targetScale) > 1e-5 || Math.abs(highlight[i] - targetGlow) > 1e-3) {
                e.scale += (targetScale - e.scale) * k;
                highlight[i] += (targetGlow - highlight[i]) * k;
                m.compose(e.position, e.quaternion, s.setScalar(e.scale));
                mesh.setMatrixAt(i, m);
                dirty = true;
            }
        }
        if (dirty) {
            mesh.instanceMatrix.needsUpdate = true;
            highlightAttr.needsUpdate = true;
        }
    }

    console.log(`Population dots: ${count} places`);
    return { mesh, entries, rankTotal, pick, worldPositionOf, update };
}
