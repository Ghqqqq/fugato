#!/usr/bin/env node
// The animals of fugato-live are drawn in Herdr Link's assets/scene.json. This
// writes the copy that the pane uses: node scripts/sync-animals.mjs [scene.json] [--check]
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

export const COPY = fileURLToPath(new URL("../plugins/codex-live/hooks/sprites.ts", import.meta.url));
export const SCENE = process.env.HERDR_LINK_SCENE || path.join(os.homedir(), "Documents/herdr-link/assets/scene.json");

// Only what the pane shows: no tent, and the large animals stand still, in the pose of the home's sky.
export function spritesModule(scene) {
  const pick = (sprites, poses) => Object.fromEntries(["claude", "codex", "agy"].map(kind =>
    [kind, Object.fromEntries(poses.map(pose => [pose, sprites[kind][pose]]))]));
  const whole = pick(scene.sprites, ["look", "b", "rest"]), small = pick(scene.small.sprites, ["look", "a", "b", "rest"]);
  const used = [...new Set(JSON.stringify([whole, small]).match(/"[a-z.]+"(?!:)/g).join("").replace(/[".]/g, ""))].sort();
  const inks = Object.fromEntries(["dark", "light"].map(theme => [theme, Object.fromEntries(used.map(ink => [ink, scene.inks[theme][ink]]))]));
  const lines = value => JSON.stringify(value, null, 2).replace(/\[\s+([^\]]+?)\s+\]/g, (_, rows) => `[${rows.replace(/\s+/g, " ")}]`);
  return `// Written by scripts/sync-animals.mjs from Herdr Link's assets/scene.json. Change the drawings there.\n`
    + `export const inks: Record<'dark' | 'light', Record<string, string>> = ${lines(inks)};\n`
    + `export const whole = ${lines(whole)};\nexport const small = ${lines(small)};\n`;
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2), check = args.includes("--check");
  const text = spritesModule(JSON.parse(fs.readFileSync(args.find(arg => arg !== "--check") ?? SCENE, "utf8")));
  if (!check) fs.writeFileSync(COPY, text);
  else if (fs.readFileSync(COPY, "utf8") !== text) {
    console.error("The animals changed. Run: node scripts/sync-animals.mjs");
    process.exitCode = 1;
  }
}
