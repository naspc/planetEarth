import * as THREE from 'three';

// Approximate star colours by spectral class (O/B blue-white → M red-orange),
// weighted by how common they look to the naked eye.
const STAR_CLASSES = [
    { color: 0x9bb0ff, weight: 0.06 }, // O / B
    { color: 0xaabfff, weight: 0.12 }, // A
    { color: 0xcad7ff, weight: 0.16 }, // F
    { color: 0xf8f7ff, weight: 0.24 }, // white
    { color: 0xfff4ea, weight: 0.18 }, // G (sun-like)
    { color: 0xffd2a1, weight: 0.15 }, // K
    { color: 0xffb56c, weight: 0.09 }, // M
];

function pickStarColor() {
    let r = Math.random();
    for (const c of STAR_CLASSES) {
        if ((r -= c.weight) <= 0) return new THREE.Color(c.color);
    }
    return new THREE.Color(0xffffff);
}

// Random direction, with some stars pulled toward a band so the field
// isn't uniform: a hint of the galactic plane.
const galacticNormal = new THREE.Vector3(0.3, 0.85, -0.42).normalize();
function randomDirection(target) {
    const u = Math.random() * 2 - 1;
    const theta = Math.random() * Math.PI * 2;
    const s = Math.sqrt(1 - u * u);
    target.set(s * Math.cos(theta), u, s * Math.sin(theta));
    if (Math.random() < 0.35) {
        // squash toward the plane
        const d = target.dot(galacticNormal);
        target.addScaledVector(galacticNormal, -d * 0.85).normalize();
    }
    return target;
}

const vertexShader = /* glsl */ `
    attribute float aSize;
    attribute float aBrightness;
    attribute float aPhase;
    uniform float uTime;
    uniform float uPixelRatio;
    varying vec3 vColor;
    varying float vBrightness;

    void main() {
        vColor = color;
        // Gentle scintillation; brighter stars twinkle a touch more visibly.
        float twinkle = 0.82 + 0.18 * sin(uTime * (0.6 + aPhase * 2.2) + aPhase * 40.0);
        vBrightness = aBrightness * twinkle;
        gl_PointSize = aSize * uPixelRatio;
        gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
    }
`;

const fragmentShader = /* glsl */ `
    varying vec3 vColor;
    varying float vBrightness;

    void main() {
        vec2 p = gl_PointCoord - 0.5;
        float d2 = dot(p, p) * 4.0;          // 0 at centre, 1 at the edge
        float core = exp(-d2 * 18.0);        // tight bright core
        float halo = exp(-d2 * 5.0) * 0.25;  // soft falloff
        float a = (core + halo) * vBrightness;
        if (a < 0.003) discard;
        gl_FragColor = vec4(vColor * a, 1.0);
        #include <tonemapping_fragment>
        #include <colorspace_fragment>
    }
`;

export default function getStarfield({ numStars = 9000, radius = 600, renderer } = {}) {
    const positions = new Float32Array(numStars * 3);
    const colors = new Float32Array(numStars * 3);
    const sizes = new Float32Array(numStars);
    const brightness = new Float32Array(numStars);
    const phases = new Float32Array(numStars);
    const dir = new THREE.Vector3();

    for (let i = 0; i < numStars; i++) {
        randomDirection(dir).multiplyScalar(radius);
        positions.set([dir.x, dir.y, dir.z], i * 3);

        const c = pickStarColor();
        colors.set([c.r, c.g, c.b], i * 3);

        // Magnitude distribution: most stars are faint, a handful are bright.
        const m = Math.pow(Math.random(), 9);
        sizes[i] = 1.6 + m * 5.5;
        brightness[i] = 0.16 + Math.random() * 0.2 + m * 2.2; // a few bright standouts
        phases[i] = Math.random();
    }

    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute('position', new THREE.BufferAttribute(positions, 3));
    geometry.setAttribute('color', new THREE.BufferAttribute(colors, 3));
    geometry.setAttribute('aSize', new THREE.BufferAttribute(sizes, 1));
    geometry.setAttribute('aBrightness', new THREE.BufferAttribute(brightness, 1));
    geometry.setAttribute('aPhase', new THREE.BufferAttribute(phases, 1));

    const material = new THREE.ShaderMaterial({
        uniforms: {
            uTime: { value: 0 },
            uPixelRatio: { value: renderer ? renderer.getPixelRatio() : 1 },
        },
        vertexShader,
        fragmentShader,
        vertexColors: true,
        transparent: true,
        depthWrite: false,
        blending: THREE.AdditiveBlending,
    });

    const points = new THREE.Points(geometry, material);
    points.frustumCulled = false;
    points.renderOrder = -1;
    return points;
}

// A soft glow sprite for the sun, placed far away along the sun direction.
export function createSun(sunDir, distance = 500) {
    const size = 256;
    const canvas = document.createElement('canvas');
    canvas.width = canvas.height = size;
    const ctx = canvas.getContext('2d');
    const g = ctx.createRadialGradient(size / 2, size / 2, 0, size / 2, size / 2, size / 2);
    g.addColorStop(0.0, 'rgba(255,255,255,1)');
    g.addColorStop(0.06, 'rgba(255,250,235,1)');
    g.addColorStop(0.18, 'rgba(255,220,170,0.35)');
    g.addColorStop(0.45, 'rgba(255,180,110,0.08)');
    g.addColorStop(1.0, 'rgba(255,160,90,0)');
    ctx.fillStyle = g;
    ctx.fillRect(0, 0, size, size);

    const texture = new THREE.CanvasTexture(canvas);
    texture.colorSpace = THREE.SRGBColorSpace;
    const sprite = new THREE.Sprite(
        new THREE.SpriteMaterial({
            map: texture,
            color: new THREE.Color(1.6, 1.6, 1.6),
            blending: THREE.AdditiveBlending,
            depthWrite: false,
            transparent: true,
        }),
    );
    sprite.position.copy(sunDir).normalize().multiplyScalar(distance);
    sprite.scale.setScalar(distance * 0.12);
    return sprite;
}
