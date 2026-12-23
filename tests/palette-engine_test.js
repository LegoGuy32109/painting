import { test } from "bun:test";
// @ts-check

import { assertEquals } from "./support/assert.ts";
import {
  addColorToWell,
  clearWell,
  colorFromWell,
  emptyWell,
  rgbFromHex,
} from "../src/shared/palette-engine.js";

test("custom wells start empty and display the specified empty color", () => {
  assertEquals(emptyWell(), {
    totalRed: 0,
    totalGreen: 0,
    totalBlue: 0,
    totalMaximum: 0,
    numberOfColors: 0,
  });
  assertEquals(colorFromWell(emptyWell()), "#ffece5");
});

test("mixing stores each source RGB value and its maximum", () => {
  const mixed = addColorToWell(emptyWell(), "#b02e26");
  assertEquals(mixed, {
    totalRed: 176,
    totalGreen: 46,
    totalBlue: 38,
    totalMaximum: 176,
    numberOfColors: 1,
  });
  assertEquals(colorFromWell(mixed), "#b02e26");
});

test("mixing uses integer averages and brightness gain", () => {
  const redThenBlue = addColorToWell(
    addColorToWell(emptyWell(), "#ff0000"),
    "#0000ff",
  );
  assertEquals(colorFromWell(redThenBlue), "#fe00fe");
});

test("invalid source colors leave a well unchanged", () => {
  const well = emptyWell();
  assertEquals(addColorToWell(well, "rgb(0 0 0)"), well);
  assertEquals(rgbFromHex("#abc"), null);
});

test("water clearing resets every custom-well accumulator", () => {
  const filled = addColorToWell(emptyWell(), "#3c44aa");
  assertEquals(clearWell(filled), emptyWell());
});
