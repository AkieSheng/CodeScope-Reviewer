type Rgb = [number, number, number];

function rgb(hex: string): Rgb | undefined {
  if (!/^#[0-9a-f]{6}$/i.test(hex)) return;
  return [1, 3, 5].map((offset) => Number.parseInt(hex.slice(offset, offset + 2), 16)) as Rgb;
}

function luminance(color: Rgb) {
  const [r, g, b] = color.map((channel) => {
    const value = channel / 255;
    return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
  }) as Rgb;
  return r * 0.2126 + g * 0.7152 + b * 0.0722;
}

export function tokenContrast(background: string, foreground: string) {
  const paper = rgb(background);
  const ink = rgb(foreground);
  if (!paper || !ink) return (color: string) => color;
  const blend = (color: Rgb, target: Rgb, amount: number) =>
    color.map((channel, index) => Math.round(channel + (target[index]! - channel) * amount)) as Rgb;
  // The active line mixes 4% of the theme foreground into the workspace background.
  const backgrounds = [luminance(paper), luminance(blend(paper, ink, 0.04))];
  const readable = (color: Rgb) => {
    const value = luminance(color);
    return backgrounds.every((background) =>
      (Math.max(value, background) + 0.05) / (Math.min(value, background) + 0.05) >= 4.5);
  };
  const black: Rgb = [0, 0, 0];
  const white: Rgb = [255, 255, 255];
  const target = readable(black) ? black : white;
  const adjusted = new Map<string, string>();
  return (color: string) => {
    const cached = adjusted.get(color);
    if (cached !== undefined) return cached;
    const original = rgb(color);
    if (!original || readable(original)) {
      adjusted.set(color, color);
      return color;
    }
    let low = 0;
    let high = 256;
    while (high - low > 1) {
      const mid = (low + high) >> 1;
      if (readable(blend(original, target, mid / 256))) high = mid;
      else low = mid;
    }
    const result = '#' + blend(original, target, high / 256).map((channel) => channel.toString(16).padStart(2, '0')).join('');
    adjusted.set(color, result);
    return result;
  };
}
