/**
 * GLSL ES 3.00 (WebGL2) shader programs for KaloLumen-style multi-layer surface rendering:
 *  1. Shadow map pass with per-layer clipping planes (light enters sliced cavities)
 *  2. G-Buffer pass (view-space normals + hardware DEPTH_COMPONENT24)
 *  3. Multi-scale hemisphere SSAO + depth-aware bilateral blur (deep cavity occlusion)
 *  4. Wet-tissue PBR pass (GGX microfacet + wet mucosal clearcoat + wrapped organic diffuse
 *     + 3×3 PCF soft shadow + SSAO + studio fill/rim + two-sided cavity lighting)
 */

const CLIP_CHECK_GLSL = `
uniform int uClipCount;
uniform vec4 uClipPlanes[4];

bool isClipped(vec3 worldPos) {
  for (int i = 0; i < 4; i++) {
    if (i >= uClipCount) break;
    if (dot(worldPos, uClipPlanes[i].xyz) + uClipPlanes[i].w < 0.0) {
      return true;
    }
  }
  return false;
}
`;

// ── 1. Directional Shadow Map Pass ──
export const SHADOW_VS = `#version 300 es
precision highp float;
layout(location = 0) in vec3 aPos;
uniform mat4 uLightVP;
out vec3 vWorldPos;
void main() {
  vWorldPos = aPos;
  gl_Position = uLightVP * vec4(aPos, 1.0);
}
`;

export const SHADOW_FS = `#version 300 es
precision highp float;
in vec3 vWorldPos;
${CLIP_CHECK_GLSL}
out vec4 fragColor;
void main() {
  if (isClipped(vWorldPos)) discard;
  fragColor = vec4(1.0);
}
`;

// ── 2. G-Buffer Normal + Depth Pass (for SSAO) ──
export const GBUFFER_VS = `#version 300 es
precision highp float;
layout(location = 0) in vec3 aPos;
layout(location = 1) in vec3 aNormal;
uniform mat4 uMVP;
uniform mat4 uView;
out vec3 vWorldPos;
out vec3 vViewNormal;
void main() {
  vWorldPos = aPos;
  vViewNormal = mat3(uView) * aNormal;
  gl_Position = uMVP * vec4(aPos, 1.0);
}
`;

export const GBUFFER_FS = `#version 300 es
precision highp float;
in vec3 vWorldPos;
in vec3 vViewNormal;
${CLIP_CHECK_GLSL}
out vec4 fragNormal;
void main() {
  if (isClipped(vWorldPos)) discard;
  vec3 n = normalize(vViewNormal);
  if (!gl_FrontFacing) n = -n;
  fragNormal = vec4(n * 0.5 + 0.5, 1.0);
}
`;

// ── Fullscreen Triangle Vertex Shader (shared by SSAO & Blur) ──
export const FULLSCREEN_VS = `#version 300 es
precision highp float;
out vec2 vUv;
void main() {
  // Single overscan triangle covering [-1, 1] NDC with zero VBO
  vec2 pos = vec2((gl_VertexID == 1) ? 3.0 : -1.0, (gl_VertexID == 2) ? 3.0 : -1.0);
  vUv = pos * 0.5 + 0.5;
  gl_Position = vec4(pos, 0.0, 1.0);
}
`;

// ── 3a. Hemisphere Screen-Space Ambient Occlusion (24 Golden-Angle samples) ──
export const SSAO_FS = `#version 300 es
precision highp float;
in vec2 vUv;
uniform sampler2D uNormalTex;
uniform sampler2D uDepthTex;
uniform mat4 uProj;
uniform mat4 uInvProj;
uniform vec2 uResolution;
uniform float uRadius;
uniform float uBias;
out vec4 fragAO;

vec3 reconstructViewPos(vec2 uv, float depth) {
  vec4 clip = vec4(uv * 2.0 - 1.0, depth * 2.0 - 1.0, 1.0);
  vec4 view = uInvProj * clip;
  return view.xyz / max(abs(view.w), 1e-5) * sign(view.w);
}

// Fast interleaved gradient noise (Jorge Jimenez) for per-pixel kernel rotation
float ign(vec2 p) {
  return fract(52.9829189 * fract(dot(p, vec2(0.06711056, 0.00583715))));
}

void main() {
  float depth = texture(uDepthTex, vUv).r;
  if (depth >= 0.9999) {
    fragAO = vec4(1.0);
    return;
  }

  vec3 viewPos = reconstructViewPos(vUv, depth);
  vec3 normal = normalize(texture(uNormalTex, vUv).xyz * 2.0 - 1.0);

  // Build orthonormal tangent frame around normal, rotated per pixel by IGN
  float angle = ign(gl_FragCoord.xy) * 6.2831853;
  vec3 rvec = vec3(cos(angle), sin(angle), 0.0);
  vec3 tangent = normalize(rvec - normal * dot(rvec, normal));
  vec3 bitangent = cross(normal, tangent);
  mat3 TBN = mat3(tangent, bitangent, normal);

  const int SAMPLES = 24;
  float occlusion = 0.0;
  float goldenAngle = 2.39996323;

  for (int i = 0; i < SAMPLES; i++) {
    float fi = (float(i) + 0.5) / float(SAMPLES);
    // Concentric + quadratic radial distribution: dense near crevices, wide for cavities
    float scale = mix(0.12, 1.0, fi * fi);
    float phi = float(i) * goldenAngle;
    float cosTheta = mix(0.18, 0.96, fract(fi * 7.31 + 0.23));
    float sinTheta = sqrt(max(0.0, 1.0 - cosTheta * cosTheta));
    vec3 dir = vec3(cos(phi) * sinTheta, sin(phi) * sinTheta, cosTheta);

    vec3 samplePos = viewPos + (TBN * dir) * (uRadius * scale);
    vec4 offset = uProj * vec4(samplePos, 1.0);
    offset.xyz /= offset.w;
    vec2 sampleUv = offset.xy * 0.5 + 0.5;
    if (sampleUv.x < 0.0 || sampleUv.x > 1.0 || sampleUv.y < 0.0 || sampleUv.y > 1.0) continue;

    float sampleDepth = texture(uDepthTex, sampleUv).r;
    if (sampleDepth >= 0.9999) continue;
    vec3 occluderPos = reconstructViewPos(sampleUv, sampleDepth);

    // View space looks down -Z, so closer geometry has LARGER z (less negative)
    float dz = occluderPos.z - samplePos.z;
    float rangeCheck = smoothstep(0.0, 1.0, uRadius / max(abs(viewPos.z - occluderPos.z), 1e-3));
    if (dz > uBias) {
      occlusion += rangeCheck;
    }
  }

  float ao = 1.0 - (occlusion / float(SAMPLES));
  fragAO = vec4(ao, ao, ao, 1.0);
}
`;

// ── 3b. Depth-Aware Bilateral Blur for SSAO ──
export const SSAO_BLUR_FS = `#version 300 es
precision highp float;
in vec2 vUv;
uniform sampler2D uAoTex;
uniform sampler2D uDepthTex;
uniform vec2 uTexelSize;
out vec4 fragAO;

void main() {
  float centerDepth = texture(uDepthTex, vUv).r;
  if (centerDepth >= 0.9999) {
    fragAO = vec4(1.0);
    return;
  }

  float sum = 0.0;
  float weightSum = 0.0;
  for (int y = -2; y <= 2; y++) {
    for (int x = -2; x <= 2; x++) {
      vec2 uv = vUv + vec2(float(x), float(y)) * uTexelSize;
      float d = texture(uDepthTex, uv).r;
      float ao = texture(uAoTex, uv).r;
      float spatial = exp(-float(x * x + y * y) * 0.22);
      float depthDiff = abs(d - centerDepth) * 80.0;
      float rangeW = exp(-depthDiff * depthDiff);
      float w = spatial * rangeW;
      sum += ao * w;
      weightSum += w;
    }
  }
  float blurred = sum / max(weightSum, 1e-4);
  fragAO = vec4(blurred, blurred, blurred, 1.0);
}
`;

// ── 4. Multi-Layer Wet-Tissue PBR + Shadow + SSAO Shading Pass ──
export const PBR_VS = `#version 300 es
precision highp float;
layout(location = 0) in vec3 aPos;
layout(location = 1) in vec3 aNormal;
uniform mat4 uMVP;
uniform mat4 uView;
uniform mat4 uLightVP;
out vec3 vWorldPos;
out vec3 vViewPos;
out vec3 vViewNormal;
out vec4 vLightSpacePos;
void main() {
  vWorldPos = aPos;
  vec4 vp = uView * vec4(aPos, 1.0);
  vViewPos = vp.xyz;
  vViewNormal = mat3(uView) * aNormal;
  vLightSpacePos = uLightVP * vec4(aPos, 1.0);
  gl_Position = uMVP * vec4(aPos, 1.0);
}
`;

export const PBR_FS = `#version 300 es
precision highp float;
in vec3 vWorldPos;
in vec3 vViewPos;
in vec3 vViewNormal;
in vec4 vLightSpacePos;

${CLIP_CHECK_GLSL}

uniform sampler2D uShadowMap;
uniform sampler2D uAoTex;
uniform vec2 uViewportSize;
uniform vec3 uSunDirView;      // unit vector TOWARD key directional light in view space
uniform vec3 uBaseColor;
uniform float uRoughness;
uniform float uWetness;
uniform float uOpacity;
uniform float uAoStrength;
uniform float uShadowStrength;

out vec4 fragColor;

const float PI = 3.14159265;

float distributionGGX(vec3 N, vec3 H, float roughness) {
  float a = roughness * roughness;
  float a2 = a * a;
  float NdotH = max(dot(N, H), 0.0);
  float denom = NdotH * NdotH * (a2 - 1.0) + 1.0;
  return a2 / max(PI * denom * denom, 1e-5);
}

float geometrySchlickGGX(float NdotV, float roughness) {
  float r = roughness + 1.0;
  float k = (r * r) / 8.0;
  return NdotV / max(NdotV * (1.0 - k) + k, 1e-5);
}

float geometrySmith(vec3 N, vec3 V, vec3 L, float roughness) {
  return geometrySchlickGGX(max(dot(N, V), 0.0), roughness) *
         geometrySchlickGGX(max(dot(N, L), 0.0), roughness);
}

float sampleShadowPCF(vec4 lightSpacePos, float NdotL) {
  vec3 proj = lightSpacePos.xyz / lightSpacePos.w;
  proj = proj * 0.5 + 0.5;
  if (proj.z > 1.0 || proj.x < 0.0 || proj.x > 1.0 || proj.y < 0.0 || proj.y > 1.0) {
    return 1.0;
  }
  float bias = max(0.0028 * (1.0 - NdotL), 0.0008);
  vec2 texel = 1.0 / vec2(textureSize(uShadowMap, 0));
  float lit = 0.0;
  for (int y = -1; y <= 1; y++) {
    for (int x = -1; x <= 1; x++) {
      float pcfDepth = texture(uShadowMap, proj.xy + vec2(float(x), float(y)) * texel).r;
      lit += (proj.z - bias <= pcfDepth) ? 1.0 : 0.0;
    }
  }
  return mix(1.0, lit / 9.0, uShadowStrength);
}

void main() {
  if (isClipped(vWorldPos)) discard;

  vec3 N = normalize(vViewNormal);
  bool insideWall = !gl_FrontFacing;
  if (insideWall) N = -N;

  vec3 V = normalize(-vViewPos);
  vec3 L = normalize(uSunDirView);
  vec3 H = normalize(V + L);

  // Sample screen-space ambient occlusion (cavity & trabecular depth)
  vec2 screenUv = gl_FragCoord.xy / max(uViewportSize, vec2(1.0));
  float rawAo = texture(uAoTex, screenUv).r;
  float ao = pow(clamp(rawAo, 0.05, 1.0), uAoStrength);

  float NdotL = max(dot(N, L), 0.0);
  float NdotV = max(dot(N, V), 0.001);
  float shadow = sampleShadowPCF(vLightSpacePos, NdotL);

  // Convert sRGB UI color to linear space before physically-based lighting;
  // inside walls of hollow chambers slightly deeper tone so lumen interior reads immediately.
  vec3 linearColor = pow(max(uBaseColor, vec3(0.001)), vec3(2.2));
  vec3 albedo = linearColor * (insideWall ? 0.82 : 1.0);

  // Wrapped organic diffuse (softens harsh terminator on biological tissue)
  float wrap = 0.16;
  float diffWrap = max((dot(N, L) + wrap) / (1.0 + wrap), 0.0);
  // Subtle warm subsurface bleed at terminator for reddish tissue
  float sssBand = exp(-pow(abs(dot(N, L) - 0.08) * 3.5, 2.0)) * 0.12;
  vec3 diffuse = albedo * (diffWrap * shadow + sssBand * vec3(1.0, 0.35, 0.22) * ao);

  // Base Cook-Torrance GGX specular
  float rough = clamp(uRoughness, 0.08, 0.95);
  float F0 = 0.04;
  float fresnel = F0 + (1.0 - F0) * pow(1.0 - max(dot(H, V), 0.0), 5.0);
  float D = distributionGGX(N, H, rough);
  float G = geometrySmith(N, V, L, rough);
  vec3 specBase = vec3((D * G * fresnel) / max(4.0 * NdotV * max(NdotL, 0.001), 1e-4)) * NdotL * shadow;

  // Wet mucosal clearcoat lobe (produces KaloLumen's crisp wet endocardial highlights)
  float Dcoat = distributionGGX(N, H, 0.11);
  float Gcoat = geometrySmith(N, V, L, 0.11);
  float Fcoat = 0.04 + 0.96 * pow(1.0 - max(dot(H, V), 0.0), 5.0);
  vec3 specWet = vec3((Dcoat * Gcoat * Fcoat) / max(4.0 * NdotV * max(NdotL, 0.001), 1e-4))
                 * NdotL * shadow * uWetness * 0.62;

  // Soft hemisphere studio ambient + cool fill + silhouette rim
  float hemi = N.y * 0.5 + 0.5;
  vec3 ambientColor = mix(vec3(0.14, 0.15, 0.18), vec3(0.32, 0.34, 0.38), hemi) * albedo * ao;

  vec3 Lfill = normalize(vec3(-0.55, -0.25, 0.78));
  float fillDiff = max(dot(N, Lfill), 0.0) * 0.22 * ao;
  vec3 fill = albedo * vec3(0.88, 0.92, 1.0) * fillDiff;

  float rim = pow(1.0 - NdotV, 3.2) * (0.20 + 0.18 * uWetness) * ao;
  vec3 rimColor = vec3(0.85, 0.90, 0.98) * rim;

  vec3 color = ambientColor + diffuse * 0.92 + fill + specBase * 0.75 + specWet + rimColor;

  // Subtle ACES-like filmic tone curve to prevent blown-out specular clipping
  color = (color * (2.51 * color + 0.03)) / (color * (2.43 * color + 0.59) + 0.14);
  color = pow(clamp(color, 0.0, 1.0), vec3(1.0 / 2.2));

  fragColor = vec4(color, uOpacity);
}
`;
