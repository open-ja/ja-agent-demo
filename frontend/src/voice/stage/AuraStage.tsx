/* SPDX-License-Identifier: Apache-2.0 */
import { useEffect, useRef } from 'react';
import type { AgentVoiceState } from '../voiceTypes.ts';
import { cn } from '../../lib/utils';

export interface AuraStageProps {
  agentState: AgentVoiceState;
  audioLevel: number;
  theme: 'light' | 'dark';
  reducedMotion?: boolean;
  onWebGLUnavailable?: () => void;
  className?: string;
}

const MAX_SHADER_DPR = 2;

const VERTEX_SHADER = `
attribute vec2 aPosition;
void main() {
  gl_Position = vec4(aPosition, 0.0, 1.0);
}
`;

/**
 * Ambient fluid ring aura fragment shader inspired by LiveKit's Aura visualizer,
 * tuned with dual-theme color science for Ja Studio's warm paper light canvas and
 * deep charcoal dark canvas.
 */
const FRAGMENT_SHADER = `
precision mediump float;

uniform vec2 uResolution;
uniform float uTime;
uniform float uSpeed;
uniform float uAmplitude;
uniform float uFrequency;
uniform float uScale;
uniform float uBlur;
uniform float uColorShift;
uniform float uMix;
uniform float uMode;
uniform vec3 uColor;

const float TAU = 6.2831853;
const float ITERATIONS = 32.0;
const float LIGHT_MODE_OPACITY = 1.42;
const float LIGHT_MODE_MIN_FADE = 0.56;

vec2 randFibo(vec2 p) {
  p = fract(p * vec2(443.897, 441.423));
  p += dot(p, p.yx + 19.19);
  return fract((p.xx + p.yx) * p.xy);
}

vec3 tonemap(vec3 x) {
  x *= 3.8;
  return x / (1.0 + x);
}

float luma(vec3 c) {
  return dot(c, vec3(0.299, 0.587, 0.114));
}

vec3 rgb2hsv(vec3 c) {
  vec4 K = vec4(0.0, -1.0 / 3.0, 2.0 / 3.0, -1.0);
  vec4 p = mix(vec4(c.bg, K.wz), vec4(c.gb, K.xy), step(c.b, c.g));
  vec4 q = mix(vec4(p.xyw, c.r), vec4(c.r, p.yzx), step(p.x, c.r));
  float d = q.x - min(q.w, q.y);
  float e = 1.0e-10;
  return vec3(abs(q.z + (q.w - q.y) / (6.0 * d + e)), d / (q.x + e), q.x);
}

vec3 hsv2rgb(vec3 c) {
  vec4 K = vec4(1.0, 2.0 / 3.0, 1.0 / 3.0, 3.0);
  vec3 p = abs(fract(c.xxx + K.xyz) * 6.0 - K.www);
  return c.z * mix(K.xxx, clamp(p - K.xxx, 0.0, 1.0), c.y);
}

float sdCircle(vec2 st, float r) {
  return length(st) - r;
}

vec2 turb(vec2 pos, float t, float it) {
  mat2 rotation = mat2(0.6, -0.25, 0.25, 0.9);
  mat2 layerRotation = mat2(0.6, -0.8, 0.8, 0.6);

  float frequency = mix(2.2, 13.5, uFrequency);
  float amplitude = uAmplitude;
  float animTime = t * 0.12 * uSpeed;

  for (int i = 0; i < 4; i++) {
    vec2 rotatedPos = pos * rotation;
    vec2 wave = sin(frequency * rotatedPos + float(i) * animTime + it);
    pos += (amplitude / frequency) * rotation[0] * wave;
    rotation *= layerRotation;
    amplitude *= mix(1.0, max(wave.x, wave.y), 0.12);
    frequency *= 1.4;
  }
  return pos;
}

void main() {
  vec2 uv = gl_FragCoord.xy / uResolution.xy;
  vec2 pos = uv - 0.5;
  pos.x *= uResolution.x / max(uResolution.y, 1.0);

  vec3 pp = vec3(0.0);
  vec3 bloom = vec3(0.0);
  float t = uTime * 0.5;

  vec2 prevPos = turb(pos, t, -1.0 / ITERATIONS);
  float spacing = mix(1.0, TAU, 0.5);

  for (float i = 1.0; i <= ITERATIONS; i += 1.0) {
    float iter = i / ITERATIONS;
    vec2 st = turb(pos, t, iter * spacing);
    float d = abs(sdCircle(st, uScale));
    float pd = distance(st, prevPos);
    prevPos = st;

    float dynamicBlur = exp2(pd * 2.0 * 1.442695) - 1.0;
    float ds = smoothstep(0.0, uBlur * 0.055 + max(dynamicBlur, 0.001), d);

    vec3 color = uColor;
    if (uColorShift > 0.01) {
      vec3 hsv = rgb2hsv(color);
      hsv.x = fract(hsv.x + (1.0 - iter) * uColorShift * 0.26);
      color = hsv2rgb(hsv);
    }

    float invd = 1.0 / max(d + dynamicBlur, 0.0015);
    pp += (ds - 1.0) * color;
    bloom += clamp(invd, 0.0, 220.0) * color;
  }

  pp /= ITERATIONS;

  // Radial vignette ensures outer bloom dissolves smoothly to zero before reaching the
  // square canvas boundary, preventing any visible rectangular edge on dark or light surfaces.
  float edgeMask = 1.0 - smoothstep(0.32, 0.49, length(uv - 0.5));

  if (uMode < 0.5) {
    bloom = bloom / (bloom + 1.8e4);
    vec3 color = (-pp + bloom * 1.8) * 1.25;
    color += (randFibo(gl_FragCoord.xy).x - 0.5) / 255.0;
    color = tonemap(color);
    float alpha = clamp(luma(color) * uMix * 1.15, 0.0, 1.0) * edgeMask;
    gl_FragColor = vec4(color * uMix * edgeMask, alpha);
  } else {
    vec3 color = -pp;
    color += (randFibo(gl_FragCoord.xy).x - 0.5) / 255.0;
    float brightness = length(color);
    vec3 dir = brightness > 0.0 ? color / brightness : color;
    float mapped = (brightness * 2.15) / (1.0 + brightness * 2.15);
    color = dir * mapped;
    float gray = dot(color, vec3(0.2, 0.5, 0.1));
    color = clamp(mix(vec3(gray), color, 2.75), 0.0, 1.0);
    float alpha = clamp(mapped * LIGHT_MODE_OPACITY, 0.0, 1.0) * edgeMask;
    float fade = mix(LIGHT_MODE_MIN_FADE, 1.0, smoothstep(0.45, 1.0, uMix));
    gl_FragColor = vec4(color * fade * edgeMask, alpha * fade);
  }
}
`;

interface AuraTargetParams {
  speed: number;
  amplitude: number;
  frequency: number;
  scale: number;
  brightness: number;
  colorShift: number;
  rgb: [number, number, number];
}

function getTargetParams(
  state: AgentVoiceState,
  audioLevel: number,
  theme: 'light' | 'dark',
): AuraTargetParams {
  const energy = Math.max(0, Math.min(1, audioLevel));

  // Ja Studio indigo -> cyan palette tuned per theme.
  const indigo: [number, number, number] = theme === 'dark' ? [0.46, 0.52, 0.99] : [0.31, 0.27, 0.90];
  const cyan: [number, number, number] = theme === 'dark' ? [0.14, 0.84, 0.94] : [0.04, 0.58, 0.66];
  const violet: [number, number, number] = theme === 'dark' ? [0.64, 0.48, 0.99] : [0.45, 0.28, 0.86];
  const amber: [number, number, number] = theme === 'dark' ? [0.96, 0.72, 0.24] : [0.76, 0.45, 0.08];
  const crimson: [number, number, number] = theme === 'dark' ? [0.97, 0.44, 0.44] : [0.85, 0.18, 0.22];

  switch (state) {
    case 'speaking':
      return {
        speed: 4.8 + energy * 3.8,
        amplitude: 0.42 + energy * 0.56,
        frequency: 0.34 + energy * 0.36,
        scale: 0.215 + energy * 0.075,
        brightness: 0.9 + energy * 0.15,
        colorShift: 0.34,
        rgb: cyan,
      };
    case 'listening':
      return {
        speed: 2.1 + energy * 2.2,
        amplitude: 0.34 + energy * 0.28,
        frequency: 0.26 + energy * 0.14,
        scale: 0.205 + energy * 0.04,
        brightness: 0.82 + energy * 0.14,
        colorShift: 0.18,
        rgb: indigo,
      };
    case 'thinking':
      return {
        speed: 5.4,
        amplitude: 0.58,
        frequency: 0.48,
        scale: 0.195,
        brightness: 0.88,
        colorShift: 0.42,
        rgb: violet,
      };
    case 'connecting':
    case 'initializing':
      return {
        speed: 3.4,
        amplitude: 0.4,
        frequency: 0.3,
        scale: 0.18,
        brightness: 0.74,
        colorShift: 0.22,
        rgb: amber,
      };
    case 'error':
      return {
        speed: 1.4,
        amplitude: 0.32,
        frequency: 0.25,
        scale: 0.19,
        brightness: 0.78,
        colorShift: 0.08,
        rgb: crimson,
      };
    case 'disconnected':
    default:
      return {
        speed: 1.15,
        amplitude: 0.28,
        frequency: 0.22,
        scale: 0.195,
        brightness: 0.68,
        colorShift: 0.16,
        rgb: indigo,
      };
  }
}

function compileShader(gl: WebGLRenderingContext, type: number, source: string): WebGLShader | null {
  const shader = gl.createShader(type);
  if (!shader) return null;
  gl.shaderSource(shader, source);
  gl.compileShader(shader);
  if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
    gl.deleteShader(shader);
    return null;
  }
  return shader;
}

/**
 * WebGL ambient fluid aura orb for the Digital Human stage.
 * Automatically caps backing pixel ratio at 2, pauses on hidden tabs, and signals
 * `onWebGLUnavailable` if the browser cannot create or loses its WebGL context.
 *
 * @author kongweiguang
 */
export function AuraStage({
  agentState,
  audioLevel,
  theme,
  reducedMotion = false,
  onWebGLUnavailable,
  className,
}: AuraStageProps) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const propsRef = useRef({ agentState, audioLevel, theme, reducedMotion });
  propsRef.current = { agentState, audioLevel, theme, reducedMotion };

  const unavailableCallbackRef = useRef(onWebGLUnavailable);
  unavailableCallbackRef.current = onWebGLUnavailable;

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;

    const gl = canvas.getContext('webgl', {
      alpha: true,
      antialias: true,
      premultipliedAlpha: true,
      powerPreference: 'default',
    });

    if (!gl) {
      unavailableCallbackRef.current?.();
      return;
    }

    const vs = compileShader(gl, gl.VERTEX_SHADER, VERTEX_SHADER);
    const fs = compileShader(gl, gl.FRAGMENT_SHADER, FRAGMENT_SHADER);
    if (!vs || !fs) {
      if (vs) gl.deleteShader(vs);
      if (fs) gl.deleteShader(fs);
      unavailableCallbackRef.current?.();
      return;
    }

    const program = gl.createProgram();
    if (!program) {
      gl.deleteShader(vs);
      gl.deleteShader(fs);
      unavailableCallbackRef.current?.();
      return;
    }

    gl.attachShader(program, vs);
    gl.attachShader(program, fs);
    gl.linkProgram(program);
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
      gl.deleteProgram(program);
      gl.deleteShader(vs);
      gl.deleteShader(fs);
      unavailableCallbackRef.current?.();
      return;
    }

    const buffer = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
    gl.bufferData(
      gl.ARRAY_BUFFER,
      new Float32Array([-1, -1, 1, -1, -1, 1, -1, 1, 1, -1, 1, 1]),
      gl.STATIC_DRAW,
    );

    const posLoc = gl.getAttribLocation(program, 'aPosition');
    const uResolution = gl.getUniformLocation(program, 'uResolution');
    const uTime = gl.getUniformLocation(program, 'uTime');
    const uSpeed = gl.getUniformLocation(program, 'uSpeed');
    const uAmplitude = gl.getUniformLocation(program, 'uAmplitude');
    const uFrequency = gl.getUniformLocation(program, 'uFrequency');
    const uScale = gl.getUniformLocation(program, 'uScale');
    const uBlur = gl.getUniformLocation(program, 'uBlur');
    const uColorShift = gl.getUniformLocation(program, 'uColorShift');
    const uMix = gl.getUniformLocation(program, 'uMix');
    const uMode = gl.getUniformLocation(program, 'uMode');
    const uColor = gl.getUniformLocation(program, 'uColor');

    gl.useProgram(program);
    gl.enableVertexAttribArray(posLoc);
    gl.vertexAttribPointer(posLoc, 2, gl.FLOAT, false, 0, 0);
    gl.clearColor(0, 0, 0, 0);

    const resize = () => {
      const rect = canvas.getBoundingClientRect();
      const dpr = Math.min(window.devicePixelRatio || 1, MAX_SHADER_DPR);
      const width = Math.max(1, Math.round(rect.width * dpr));
      const height = Math.max(1, Math.round(rect.height * dpr));
      if (canvas.width !== width || canvas.height !== height) {
        canvas.width = width;
        canvas.height = height;
        gl.viewport(0, 0, width, height);
      }
    };

    resize();
    const observer = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(resize) : null;
    observer?.observe(canvas);

    const onContextLost = (event: Event) => {
      event.preventDefault();
      unavailableCallbackRef.current?.();
    };
    canvas.addEventListener('webglcontextlost', onContextLost, false);

    const current = getTargetParams(
      propsRef.current.agentState,
      propsRef.current.audioLevel,
      propsRef.current.theme,
    );
    const currentColor: [number, number, number] = [...current.rgb];

    let elapsed = 0;
    let lastTimestamp = performance.now();
    let rafId = 0;
    let disposed = false;

    const render = (now: number) => {
      if (disposed) return;
      rafId = requestAnimationFrame(render);
      if (document.hidden) {
        lastTimestamp = now;
        return;
      }

      const dt = Math.min(0.05, Math.max(0.001, (now - lastTimestamp) / 1000));
      lastTimestamp = now;

      const { agentState: st, audioLevel: lvl, theme: th, reducedMotion: rm } = propsRef.current;
      const target = getTargetParams(st, lvl, th);
      const lerp = 1 - Math.exp(-dt * 6.5);

      current.speed += (target.speed - current.speed) * lerp;
      current.amplitude += (target.amplitude - current.amplitude) * lerp;
      current.frequency += (target.frequency - current.frequency) * lerp;
      current.scale += (target.scale - current.scale) * lerp;
      current.brightness += (target.brightness - current.brightness) * lerp;
      current.colorShift += (target.colorShift - current.colorShift) * lerp;
      currentColor[0] += (target.rgb[0] - currentColor[0]) * lerp;
      currentColor[1] += (target.rgb[1] - currentColor[1]) * lerp;
      currentColor[2] += (target.rgb[2] - currentColor[2]) * lerp;

      elapsed += dt * (rm ? 0.2 : 1);

      gl.clear(gl.COLOR_BUFFER_BIT);
      gl.uniform2f(uResolution, canvas.width, canvas.height);
      gl.uniform1f(uTime, elapsed);
      gl.uniform1f(uSpeed, rm ? Math.min(current.speed, 1.2) : current.speed);
      gl.uniform1f(uAmplitude, rm ? current.amplitude * 0.55 : current.amplitude);
      gl.uniform1f(uFrequency, current.frequency);
      gl.uniform1f(uScale, current.scale);
      gl.uniform1f(uBlur, 0.24);
      gl.uniform1f(uColorShift, current.colorShift);
      gl.uniform1f(uMix, current.brightness);
      gl.uniform1f(uMode, th === 'light' ? 1.0 : 0.0);
      gl.uniform3f(uColor, currentColor[0], currentColor[1], currentColor[2]);
      gl.drawArrays(gl.TRIANGLES, 0, 6);
    };

    rafId = requestAnimationFrame(render);

    return () => {
      disposed = true;
      cancelAnimationFrame(rafId);
      observer?.disconnect();
      canvas.removeEventListener('webglcontextlost', onContextLost, false);
      gl.deleteBuffer(buffer);
      gl.deleteProgram(program);
      gl.deleteShader(vs);
      gl.deleteShader(fs);
    };
  }, []);

  return (
    <div
      data-voice-stage="aura"
      data-agent-state={agentState}
      className={cn('relative aspect-square w-[260px] select-none sm:w-[320px] md:w-[360px]', className)}
    >
      <canvas
        ref={canvasRef}
        aria-hidden="true"
        className="h-full w-full"
      />
    </div>
  );
}
