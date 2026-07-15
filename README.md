# Fathom

Fathom is a browser-only bioluminescent deep-sea maze chase. You guide a small glowing forager through a dark trench, eating plankton while three predators hunt different signals: light, sound, and flare-lit exposure.

## Install

```bash
npm ci
```

## Development

```bash
npm run dev
```

Open the printed local URL in a browser.

## Production Build

```bash
npm run build
```

The static site is emitted to `dist/`. It is built with relative asset paths, so the directory can be served from any URL sub-path.

## Controls

- Move: Arrow keys or WASD
- Sonar pulse: Space
- Ink cloud: Shift
- Pause: Esc or P
- Menus: Up/Down or W/S, Enter or Space to confirm, Esc to go back
- Mute: M

## Goal

Eat every plankton mote to clear the trench and descend deeper. Eating brightens your forager, widening your view but making you easier for the Lanternjaw and Flarefish to detect. Sonar maps corridors around corners, but it can give the Gloamfin a sound fix. Ink breaks sight-based chases, but it does not affect the Gloamfin.
