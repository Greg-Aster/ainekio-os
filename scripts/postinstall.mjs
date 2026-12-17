#!/usr/bin/env node
/**
 * Postinstall script for MetaHuman OS monorepo
 *
 * Creates necessary symlinks that pnpm doesn't create automatically.
 * React Native + pnpm monorepo requires some packages to be accessible
 * in the app's node_modules even though they're hoisted to root.
 */

import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');

// React Native packages that need symlinks in app's node_modules
// These are transitive deps that Gradle expects to find locally
const reactNativeSymlinks = [
  '@react-native/codegen',
  '@react-native/gradle-plugin',
];

function ensureSymlink(target, linkPath) {
  // Check if target exists
  if (!fs.existsSync(target)) {
    console.log(`  ⚠ Target not found: ${target}`);
    return false;
  }

  // Remove existing link/file if it exists
  try {
    const stats = fs.lstatSync(linkPath);
    // Path exists (either file, dir, or symlink)
    fs.unlinkSync(linkPath);
  } catch (e) {
    // Path doesn't exist, which is fine
  }

  // Create parent directory if needed
  const parentDir = path.dirname(linkPath);
  if (!fs.existsSync(parentDir)) {
    fs.mkdirSync(parentDir, { recursive: true });
  }

  // Create relative symlink
  const relativeTarget = path.relative(parentDir, target);
  fs.symlinkSync(relativeTarget, linkPath);
  console.log(`  ✓ ${path.basename(linkPath)} -> ${relativeTarget}`);
  return true;
}

function setupReactNativeSymlinks() {
  const rnAppDir = path.join(rootDir, 'apps/react-native');
  const rnNodeModules = path.join(rnAppDir, 'node_modules/@react-native');
  const rootNodeModules = path.join(rootDir, 'node_modules/@react-native');

  // Check if React Native app exists
  if (!fs.existsSync(rnAppDir)) {
    console.log('React Native app not found, skipping symlinks');
    return;
  }

  // Check if root has @react-native packages
  if (!fs.existsSync(rootNodeModules)) {
    console.log('Root @react-native packages not found, skipping');
    return;
  }

  console.log('Setting up React Native symlinks...');

  // Ensure the @react-native directory exists in app's node_modules
  if (!fs.existsSync(rnNodeModules)) {
    fs.mkdirSync(rnNodeModules, { recursive: true });
  }

  for (const pkg of reactNativeSymlinks) {
    const pkgName = pkg.replace('@react-native/', '');
    const target = path.join(rootNodeModules, pkgName);
    const linkPath = path.join(rnNodeModules, pkgName);
    ensureSymlink(target, linkPath);
  }
}

function setupAgentRuntimeSymlink() {
  const target = path.join(rootDir, 'packages/agent-runtime');
  const linkDir = path.join(rootDir, 'node_modules/@metahuman');
  const linkPath = path.join(linkDir, 'agent-runtime');

  // Check if agent-runtime package exists
  if (!fs.existsSync(target)) {
    console.log('agent-runtime package not found, skipping');
    return;
  }

  // Check if symlink already exists and is valid
  if (fs.existsSync(linkPath)) {
    try {
      const stats = fs.lstatSync(linkPath);
      if (stats.isSymbolicLink()) {
        const resolvedPath = fs.realpathSync(linkPath);
        if (resolvedPath === target) {
          // Symlink already correct
          return;
        }
      }
    } catch (e) {
      // If we can't read it, recreate it
    }
  }

  console.log('Setting up agent-runtime symlink...');
  ensureSymlink(target, linkPath);
}

function stageSileroVadWebAssets() {
  const siteDir = path.join(rootDir, 'apps/site');
  const vadDistDir = path.join(siteDir, 'node_modules/@ricky0123/vad-web/dist');
  const ortDistDir = path.join(siteDir, 'node_modules/onnxruntime-web/dist');
  const destDir = path.join(siteDir, 'public/vad');

  if (!fs.existsSync(vadDistDir) || !fs.existsSync(ortDistDir)) {
    return;
  }

  fs.mkdirSync(destDir, { recursive: true });
  const assets = [
    [vadDistDir, 'silero_vad_v5.onnx'],
    [vadDistDir, 'vad.worklet.bundle.min.js'],
    [ortDistDir, 'ort-wasm-simd-threaded.mjs'],
    [ortDistDir, 'ort-wasm-simd-threaded.wasm'],
    [ortDistDir, 'ort-wasm-simd-threaded.jsep.mjs'],
    [ortDistDir, 'ort-wasm-simd-threaded.jsep.wasm'],
  ];

  let copied = 0;
  for (const [srcDir, filename] of assets) {
    const src = path.join(srcDir, filename);
    const dst = path.join(destDir, filename);
    if (!fs.existsSync(src)) continue;
    try {
      const srcStat = fs.statSync(src);
      const dstStat = fs.existsSync(dst) ? fs.statSync(dst) : null;
      if (!dstStat || dstStat.size !== srcStat.size) {
        fs.copyFileSync(src, dst);
        copied += 1;
      }
    } catch (err) {
      console.warn(`  ⚠ Could not stage ${filename}: ${err.message}`);
    }
  }
  if (copied > 0) {
    console.log(`Staged ${copied} Silero VAD / ONNX Runtime Web asset(s) to apps/site/public/vad`);
  }
}

// Run setup
console.log('MetaHuman postinstall: Setting up monorepo symlinks\n');
setupReactNativeSymlinks();
setupAgentRuntimeSymlink();
stageSileroVadWebAssets();
console.log('\nPostinstall complete!');
