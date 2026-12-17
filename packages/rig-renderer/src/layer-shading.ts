import {
  compileHighShaderGlProgram, localUniformBitGl, roundPixelsBitGl,
  Shader, Texture, textureBitGl, UniformGroup,
} from 'pixi.js'
import type { LayerShading, PixelRect } from '@koma-rig/rig-core'

// Run inside Pixi's normal mesh pass, before its premultiplied tint and opacity.
const lightingBit = {
  name: 'koma-spherical-lighting',
  fragment: {
    header: `
      uniform vec4 uSurface;
      uniform vec4 uLight;
      uniform vec4 uShade;
      uniform vec4 uGloss;
      uniform vec4 uSpot;
    `,
    end: `
      vec2 uv = uSurface.xy + vUV * uSurface.zw;
      vec2 xy = 2.0 * uv - 1.0;
      vec3 normal = normalize(vec3(xy, sqrt(max(0.01, 1.0 - dot(xy, xy)))));
      float strength = min(1.0, length(uLight.xy));
      // Judge the painted color, including at translucent antialiased edges, before multiplying.
      float luma = dot(outColor.rgb, vec3(0.2126, 0.7152, 0.0722)) / max(outColor.a, 0.00001);
      float shadowWeight = 1.0 - smoothstep(0.70, 0.90, luma);
      float incidence = dot(normal.xy, uLight.xy / max(0.001, length(uLight.xy))) - 0.30 * normal.z;
      float shadow = smoothstep(-uLight.z, uLight.z, incidence) * uShade.a * strength * shadowWeight;
      vec2 spot = (uv - uSpot.xy - uLight.xy * uLight.w) / uSpot.zw;
      float gloss = exp(-2.0 * dot(spot, spot)) * uGloss.a * strength;
      vec3 rgb = outColor.rgb * mix(vec3(1.0), uShade.rgb, shadow);
      rgb += (outColor.a - rgb) * uGloss.rgb * gloss;
      finalColor = vec4(rgb, outColor.a) * vColor;
    `,
  },
}

function color(target: Float32Array, rgb: number, opacity: number) {
  target[0] = ((rgb >> 16) & 255) / 255
  target[1] = ((rgb >> 8) & 255) / 255
  target[2] = (rgb & 255) / 255
  target[3] = opacity
}

export function createLayerMaterial(texture: Texture, rect: PixelRect) {
  const vec4 = () => ({ value: new Float32Array(4), type: 'vec4<f32>' as const })
  const lighting = new UniformGroup({ uSurface: vec4(), uLight: vec4(), uShade: vec4(), uGloss: vec4(), uSpot: vec4() })
  const shader = new Shader({
    glProgram: compileHighShaderGlProgram({
      name: 'koma-spherical-layer', bits: [localUniformBitGl, roundPixelsBitGl, textureBitGl, lightingBit],
    }),
    resources: {
      uTexture: texture.source,
      textureUniforms: { uTextureMatrix: { type: 'mat3x3<f32>', value: texture.textureMatrix.mapCoord } },
      lighting,
    },
  })
  return {
    shader,
    update(style: LayerShading) {
      const [x, y, w, h] = style.surface ?? rect
      const { uSurface, uLight, uShade, uGloss, uSpot } = lighting.uniforms
      uSurface.set([(rect[0] - x) / w, (rect[1] - y) / h, rect[2] / w, rect[3] / h])
      uLight.set([style.dirX, style.dirY ?? 0, style.shadeSoftness ?? 0.55, style.specularShift ?? -0.14])
      color(uShade, style.shadeColor ?? 0x6b8fa8, style.shadeOpacity ?? 0.16)
      color(uGloss, style.specularColor ?? 0xffffff, style.specularOpacity ?? 0.12)
      uSpot.set(style.specularCenter ?? [0.5, 0.45])
      uSpot.set(style.specularRadius ?? [0.29, 0.14], 2)
      lighting.update()
    },
  }
}
