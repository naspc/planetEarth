import * as THREE from 'three';

export const EARTH_RADIUS = 1.5;
const AXIAL_TILT = THREE.MathUtils.degToRad(23.44);

// Convert latitude/longitude to a point on the sphere, matching how
// SphereGeometry wraps an equirectangular texture (u = 0 at longitude −180°).
export function latLngToVector3(lat, lng, radius = EARTH_RADIUS, target = new THREE.Vector3()) {
    const latR = THREE.MathUtils.degToRad(lat);
    const a = THREE.MathUtils.degToRad(lng + 180);
    return target.set(
        -radius * Math.cos(a) * Math.cos(latR),
        radius * Math.sin(latR),
        radius * Math.sin(a) * Math.cos(latR),
    );
}

// ─────────────────────────────────────────────────────────────────────────────
// Surface: day map lit by the sun, city lights on the night side, a sun glint
// on the oceans, cloud shadows, and a thin haze toward the limb.
// Everything is computed in world space against a fixed sun direction.
// ─────────────────────────────────────────────────────────────────────────────
const surfaceVertex = /* glsl */ `
    varying vec2 vUv;
    varying vec3 vNormalW;
    varying vec3 vPosW;

    void main() {
        vUv = uv;
        vNormalW = normalize(mat3(modelMatrix) * normal);
        vec4 worldPos = modelMatrix * vec4(position, 1.0);
        vPosW = worldPos.xyz;
        gl_Position = projectionMatrix * viewMatrix * worldPos;
    }
`;

const surfaceFragment = /* glsl */ `
    uniform sampler2D dayMap;
    uniform sampler2D nightMap;
    uniform sampler2D oceanMap;
    uniform sampler2D cloudMap;
    uniform vec3 sunDir;
    uniform float cloudOffset;

    varying vec2 vUv;
    varying vec3 vNormalW;
    varying vec3 vPosW;

    void main() {
        vec3 N = normalize(vNormalW);
        vec3 V = normalize(cameraPosition - vPosW);
        vec3 L = normalize(sunDir);

        float NdotL = dot(N, L);
        float NdotV = max(dot(N, V), 0.0);

        // Soft terminator: real twilight spreads roughly 6–18° past the line.
        float daylight = smoothstep(-0.12, 0.28, NdotL);
        float diffuse = max(NdotL, 0.0);

        vec3 day = texture2D(dayMap, vUv).rgb;
        float ocean = texture2D(oceanMap, vUv).r;

        // Clouds drift relative to the ground; sample them shifted slightly
        // away from the sun so their shadows fall beside them.
        vec2 cloudUv = vec2(vUv.x - cloudOffset, vUv.y);
        float cloud = texture2D(cloudMap, cloudUv).r;
                float cloudCover = smoothstep(0.08, 1.0, cloud);
        float cloudShadow = cloudCover * 0.4;

        // Oceans: a little deeper and bluer than the photo, with a sun glint.
        day = mix(day, day * vec3(0.75, 0.88, 1.05), ocean * 0.6);
        vec3 H = normalize(L + V);
        float glint = pow(max(dot(N, H), 0.0), 300.0) * 0.7 + pow(max(dot(N, H), 0.0), 30.0) * 0.04;
        vec3 specular = vec3(1.0, 0.93, 0.8) * glint * ocean * (1.0 - cloudCover) * step(0.0, NdotL);

        vec3 sunColor = vec3(1.0, 0.97, 0.92) * 1.9;
        vec3 lit = day * sunColor * diffuse * (1.0 - cloudShadow) + specular;

        // A faint blue fill so the night side isn't pure black.
        lit += day * vec3(0.012, 0.018, 0.03);

        // City lights: only where it's dark, dimmed under clouds.
        vec3 lights = texture2D(nightMap, vUv).rgb;
        lights = pow(lights, vec3(1.4)) * vec3(1.0, 0.82, 0.55) * 3.0;
        lit += lights * (1.0 - daylight) * (1.0 - cloudCover * 0.75);

        // Atmospheric haze toward the limb, warmer along the terminator.
        float fresnel = pow(1.0 - NdotV, 3.0);
        float twilight = smoothstep(-0.25, 0.05, NdotL) * (1.0 - smoothstep(0.0, 0.45, NdotL));
        vec3 haze = mix(vec3(0.3, 0.55, 1.0), vec3(1.0, 0.45, 0.2), twilight * 0.7);
        lit += haze * fresnel * smoothstep(-0.2, 0.4, NdotL) * 0.6;

        gl_FragColor = vec4(lit, 1.0);
        #include <tonemapping_fragment>
        #include <colorspace_fragment>
    }
`;

// ─────────────────────────────────────────────────────────────────────────────
// Clouds: white, sun-lit, fading out on the night side.
// ─────────────────────────────────────────────────────────────────────────────
const cloudFragment = /* glsl */ `
    uniform sampler2D cloudMap;
    uniform vec3 sunDir;

    varying vec2 vUv;
    varying vec3 vNormalW;
    varying vec3 vPosW;

    // The cloud map is only 1024×512, so blur it slightly to hide hard pixel edges.
    float softCloud(vec2 uv) {
        // A mip bias gives a cheap blur in a single texture read.
        return texture2D(cloudMap, uv, 0.8).r;
    }

    void main() {
        vec3 N = normalize(vNormalW);
        float NdotL = dot(N, normalize(sunDir));
        float lit = smoothstep(-0.15, 0.45, NdotL);

        float density = pow(smoothstep(0.12, 1.0, softCloud(vUv)), 1.3);
        // Sunset-tinted edge along the terminator.
        float twilight = smoothstep(-0.2, 0.05, NdotL) * (1.0 - smoothstep(0.0, 0.35, NdotL));
        vec3 color = mix(vec3(1.0), vec3(1.0, 0.6, 0.4), twilight * 0.6) * (0.03 + lit * 0.85);

        float alpha = density * mix(0.12, 0.78, lit);
        gl_FragColor = vec4(color, alpha);
        #include <tonemapping_fragment>
        #include <colorspace_fragment>
    }
`;

// ─────────────────────────────────────────────────────────────────────────────
// Atmosphere shell: drawn from the inside (BackSide) so it shows as a glow
// ring past the edge of the planet, densest at the limb and fading outward.
// ─────────────────────────────────────────────────────────────────────────────
const atmosphereFragment = /* glsl */ `
    uniform vec3 sunDir;
    uniform float limb;   // value of -dot(N, V) where the shell meets the planet's edge

    varying vec3 vNormalW;
    varying vec3 vPosW;

    void main() {
        vec3 N = normalize(vNormalW);
        vec3 V = normalize(cameraPosition - vPosW);
        float t = clamp(-dot(N, V) / limb, 0.0, 1.0);
        float density = pow(t, 3.5);

        float NdotL = dot(N, normalize(sunDir));
        float sunlit = smoothstep(-0.35, 0.5, NdotL);
        float twilight = smoothstep(-0.35, 0.0, NdotL) * (1.0 - smoothstep(0.0, 0.35, NdotL));

        vec3 sky = vec3(0.3, 0.6, 1.0);
        vec3 sunset = vec3(1.0, 0.45, 0.2);
        vec3 color = mix(sky, sunset, twilight * 0.65) * (0.04 + sunlit * 0.85);

        gl_FragColor = vec4(color * density, density);
        #include <tonemapping_fragment>
        #include <colorspace_fragment>
    }
`;

export function createEarth({ loader, renderer, sunDir }) {
    const anisotropy = Math.min(4, renderer.capabilities.getMaxAnisotropy());
    const colorTex = (url) => {
        const t = loader.load(url);
        t.colorSpace = THREE.SRGBColorSpace;
        t.anisotropy = anisotropy;
        return t;
    };
    const dataTex = (url) => {
        const t = loader.load(url);
        t.anisotropy = anisotropy;
        return t; // scalar data: leave as NoColorSpace
    };

    const dayMap = colorTex('img/earth-2k.jpg');
    const nightMap = colorTex('img/earthNight-2k.jpg');
    const oceanMap = dataTex('img/earthSpec.jpg');
    const cloudMap = dataTex('img/clouds.jpg');

    // The tilt lives on the outer group; the planet spins inside it around its own axis.
    const tilt = new THREE.Group();
    tilt.rotation.z = -AXIAL_TILT;

    const spin = new THREE.Group();
    tilt.add(spin);

    const geometry = new THREE.SphereGeometry(EARTH_RADIUS, 96, 64);

    const surface = new THREE.Mesh(
        geometry,
        new THREE.ShaderMaterial({
            uniforms: {
                dayMap: { value: dayMap },
                nightMap: { value: nightMap },
                oceanMap: { value: oceanMap },
                cloudMap: { value: cloudMap },
                sunDir: { value: sunDir },
                cloudOffset: { value: 0 },
            },
            vertexShader: surfaceVertex,
            fragmentShader: surfaceFragment,
        }),
    );
    spin.add(surface);

    const clouds = new THREE.Mesh(
        new THREE.SphereGeometry(EARTH_RADIUS * 1.008, 96, 64),
        new THREE.ShaderMaterial({
            uniforms: { cloudMap: { value: cloudMap }, sunDir: { value: sunDir } },
            vertexShader: surfaceVertex,
            fragmentShader: cloudFragment,
            transparent: true,
            depthWrite: false,
        }),
    );
    clouds.renderOrder = 1;
    tilt.add(clouds);

    const shellRadius = EARTH_RADIUS * 1.12;
    const atmosphere = new THREE.Mesh(
        new THREE.SphereGeometry(shellRadius, 64, 32),
        new THREE.ShaderMaterial({
            uniforms: {
                sunDir: { value: sunDir },
                limb: { value: Math.sqrt(1 - (EARTH_RADIUS / shellRadius) ** 2) },
            },
            vertexShader: surfaceVertex,
            fragmentShader: atmosphereFragment,
            side: THREE.BackSide,
            transparent: true,
            depthWrite: false,
            blending: THREE.AdditiveBlending,
        }),
    );
    atmosphere.renderOrder = 3;
    tilt.add(atmosphere); // a sphere: no need to spin it

    // Start with Europe and Africa facing the camera.
    spin.rotation.y = THREE.MathUtils.degToRad(-100);
    let cloudDrift = 0;

    return {
        object: tilt,
        spin, // add things here to rotate with the ground
        surface,
        update(dt, spinSpeed) {
            spin.rotation.y += spinSpeed * dt;
            cloudDrift += 0.006 * dt; // clouds slowly slide over the ground
            clouds.rotation.y = spin.rotation.y + cloudDrift;
            surface.material.uniforms.cloudOffset.value = cloudDrift / (Math.PI * 2);
        },
    };
}
