import assert from "node:assert/strict";
import { join } from "node:path";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const { DARK_THEMES, THEME_OPTIONS } = await jiti.import("../lib/theme.ts");
const { enMessages } = await jiti.import("../lib/i18n/messages/en.ts");

const themes = THEME_OPTIONS.map((option) => ({ id: option.id, label: enMessages[option.label] }));
const TEXT_TOKENS = ["text", "text-muted", "text-dim", "accent"];
const BACKGROUND_TOKENS = ["bg", "bg-panel", "bg-hover", "bg-selected", "user-bg", "assistant-bg", "tool-bg"];
const BUTTON_TOKENS = ["accent", "accent-hover"];
const NEUTRAL_DARK_TOKENS = ["bg", "bg-panel", "bg-hover", "bg-selected", "border", "text", "text-muted", "text-dim", "user-bg", "tool-bg"];

function channels(hex) {
  return (hex.length === 4 ? [...hex.slice(1)].map((digit) => digit + digit) : hex.slice(1).match(/../g));
}

function contrast(a, b) {
  const luminance = (color) => {
    const trimmed = color.trim();
    const lab = trimmed.match(/^lab\(\s*([\d.]+)%?\s+([+-]?[\d.]+)\s+([+-]?[\d.]+)/i);
    if (lab) {
      const L = Number(lab[1]);
      const la = Number(lab[2]);
      const lb = Number(lab[3]);
      const fy = (L + 16) / 116;
      const fx = la / 500 + fy;
      const fz = fy - lb / 200;
      const d = 6 / 29;
      const inv = (t) => (t > d ? t ** 3 : 3 * d * d * (t - 4 / 29));
      // D50 -> D65 Bradford chromatic adaptation -> Linear sRGB luminance
      const x50 = 0.96422 * inv(fx);
      const y50 = 1.00000 * inv(fy);
      const z50 = 0.82521 * inv(fz);
      const r = Math.max(0, Math.min(1, +3.1338561 * x50 - 1.6168667 * y50 - 0.4906146 * z50));
      const g = Math.max(0, Math.min(1, -0.9787684 * x50 + 1.9161415 * y50 + 0.0334540 * z50));
      const bl = Math.max(0, Math.min(1, +0.0719453 * x50 - 0.2289914 * y50 + 1.4052427 * z50));
      return r * 0.2126 + g * 0.7152 + bl * 0.0722;
    }
    const oklch = trimmed.match(/^oklch\(\s*([\d.]+)\s+([\d.]+)\s+([\d.]+)/i);
    if (oklch) {
      const L = Number(oklch[1]);
      const C = Number(oklch[2]);
      const rad = (Number(oklch[3]) * Math.PI) / 180;
      const oa = C * Math.cos(rad);
      const ob = C * Math.sin(rad);
      const l = (L + 0.3963377774 * oa + 0.2158037573 * ob) ** 3;
      const m = (L - 0.1055613458 * oa - 0.0638541728 * ob) ** 3;
      const s = (L - 0.0894841775 * oa - 1.2914855480 * ob) ** 3;
      const r = Math.max(0, Math.min(1, +4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s));
      const g = Math.max(0, Math.min(1, -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s));
      const bl = Math.max(0, Math.min(1, -0.0041960863 * l - 0.7034186147 * m + 1.7076147010 * s));
      return r * 0.2126 + g * 0.7152 + bl * 0.0722;
    }
    const [red, green, blue] = channels(trimmed).map((part) => {
      const value = parseInt(part, 16) / 255;
      return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
    });
    return red * 0.2126 + green * 0.7152 + blue * 0.0722;
  };
  const values = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (values[0] + 0.05) / (values[1] + 0.05);
}

/**
 * Settings › General's theme swatches: every palette applies, is kept across a
 * reload and fits its swatch on a desktop and two phone widths. The desktop run
 * also reads each palette's contrast, the system preference and the arrow keys.
 */
export async function checkThemes({ browser, base, artifacts }) {
  for (const width of [1440, 390, 320]) {
    const desktop = width === 1440;
    const context = await browser.newContext({ viewport: { width, height: 900 }, locale: "en-US", colorScheme: "light", reducedMotion: "reduce" });
    const page = await context.newPage();
    page.setDefaultTimeout(30_000);
    const errors = [];
    page.on("pageerror", (error) => errors.push(error.message));
    try {
      const settings = page.getByRole("button", { name: "Settings", exact: true });
      const radio = (label) => page.getByRole("radio", { name: label, exact: true });
      // The radio itself is visually hidden: its label is what a pointer reaches.
      const pick = (label) => radio(label).locator("..").click();
      const openSettings = async () => {
        if (!desktop) await page.getByRole("button", { name: "Show sidebar", exact: true }).click();
        await settings.click();
        // The section tabs on a desktop, the list of sections a phone opens Settings on.
        await page.getByRole("navigation", { name: "Settings", exact: true }).getByRole("button", { name: "General", exact: true }).click();
        await radio("System").waitFor({ state: "attached" });
      };
      const expectTheme = async (theme) => {
        await page.waitForFunction((value) => document.documentElement.dataset.theme === value, theme);
        const dark = DARK_THEMES.includes(theme);
        assert.equal(await page.locator("html").evaluate((root) => root.classList.contains("dark")), dark, `${theme}: the dark class`);
        assert.equal(await page.locator("html").evaluate((root) => getComputedStyle(root).colorScheme), dark ? "dark" : "light", `${theme}: color-scheme`);
      };
      const tokens = (names) => page.locator("html").evaluate((root, keys) => {
        const style = getComputedStyle(root);
        return Object.fromEntries(keys.map((key) => [key, style.getPropertyValue(`--${key}`).trim()]));
      }, names);

      await page.goto(base);
      await openSettings();
      assert.deepEqual(
        await page.locator(".settings-theme-options").getByRole("radio").evaluateAll((radios) => radios.map((input) => input.value)),
        themes.map((theme) => theme.id),
      );
      // A fresh profile follows the system and has stored nothing, so System is picked last:
      // picking the checked swatch changes nothing.
      const [system, ...palettes] = themes;
      assert.equal(await radio(system.label).isChecked(), true);
      await expectTheme("light");
      assert.equal(await page.evaluate(() => localStorage.getItem("pi-theme")), null);
      for (const { id, label } of [...palettes, system]) {
        const resolved = id === "auto" ? "light" : id;
        await pick(label);
        await expectTheme(resolved);
        assert.equal(await radio(label).isChecked(), true);
        assert.equal(await page.evaluate(() => localStorage.getItem("pi-theme")), id);
        assert.equal(await page.locator(".settings-theme-options").evaluate((group) => {
          const box = group.getBoundingClientRect();
          return [...group.querySelectorAll(".settings-theme-name")].every((name) => {
            const fill = name.parentElement;
            return name.scrollWidth <= name.clientWidth
              && name.scrollHeight <= name.clientHeight
              && fill.getBoundingClientRect().right <= box.right
              && getComputedStyle(fill).backgroundColor !== "rgba(0, 0, 0, 0)";
          }) && box.right <= document.documentElement.clientWidth;
        }), true, `Theme names must fit their swatches at ${width}px (${id})`);
        if (!desktop) continue;

        const colors = await tokens([...TEXT_TOKENS, ...BACKGROUND_TOKENS, ...BUTTON_TOKENS, "accent-contrast"]);
        for (const foreground of TEXT_TOKENS) {
          for (const background of BACKGROUND_TOKENS) {
            assert.ok(contrast(colors[foreground], colors[background]) >= 4.5, `${id}: ${foreground} on ${background} must meet WCAG AA`);
          }
        }
        for (const background of BUTTON_TOKENS) {
          assert.ok(contrast(colors["accent-contrast"], colors[background]) >= 4.5, `${id}: accent-contrast on ${background} must meet WCAG AA`);
        }
        await page.reload();
        await expectTheme(resolved);
        await openSettings();
        assert.equal(await radio(label).isChecked(), true, `${id} must survive a reload`);
      }

      if (desktop) {
        // System follows the browser's scheme; a picked palette does not.
        await pick("System");
        await page.emulateMedia({ colorScheme: "dark" });
        await expectTheme("dark");
        await pick("Pine");
        await page.emulateMedia({ colorScheme: "light" });
        await expectTheme("pine");
        // The swatches are one radio group: an arrow key moves the choice.
        await radio("Rose").focus();
        await radio("Rose").press("ArrowRight");
        await expectTheme("dark");
        assert.equal(await radio("Dark").isChecked(), true);
        for (const [key, value] of Object.entries(await tokens(NEUTRAL_DARK_TOKENS))) {
          assert.equal(new Set(channels(value)).size, 1, `Dark's --${key} must stay a neutral gray`);
        }
      }
      assert.deepEqual(errors, [], `Browser errors in the themes check at ${width}px`);
    } catch (error) {
      await page.screenshot({ path: join(artifacts, `themes-failure-${width}.png`) }).catch(() => {});
      throw error;
    } finally {
      await context.close();
    }
  }
  console.log("PASS: every theme applies, persists and fits its swatch; contrast, system preference and arrow keys on a desktop");
}
