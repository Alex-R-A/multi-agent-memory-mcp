const COMMON = new Set(`the and for with that this what was were are is in on of to it we do does did be or an as at by from
  not but about please last week carry thing things stuff pick up continue resume again going working work over back
  where when how why who has have had can could should would will you your our us me my let get got there some any out
  off if so now just also then than they them`.split(/\s+/));
const MAX_WORDS = 32;

export function words(query) {
  const found = query.toLowerCase().match(/[\p{L}\p{N}_]+/gu) ?? [];
  return [...new Set(found.filter((word) => word.length > 1 && !COMMON.has(word)))].slice(0, MAX_WORDS);
}

// Summaries and reasons are one line. Reading a text column back stops at a zero byte, so none may be stored.
export const oneLine = (text) => text.replace(/[\s\p{Cc}]+/gu, ' ').trim();

export function firstLine(text, max = 200) {
  const lines = text.split('\n').map((line) => line.replace(/^[#>*\-\s]+/, '').trim()).filter(Boolean);
  let line = lines[0] ?? '';
  if (/^\s*#/.test(text) && lines[1]) line += `: ${lines[1]}`;
  return clip(line, max);
}

export const clip = (text, max) => (text.length > max ? `${text.slice(0, max - 3).toWellFormed()}...` : text);

export const slug = (text) => text.toLowerCase().normalize('NFKD').replace(/[^\p{L}\p{N}]+/gu, '-').replace(/^-+|-+$/g, '').slice(0, 60).replace(/-+$/, '');

export const count = (number, one, many = `${one}s`) => `${number.toLocaleString('en-US')} ${number === 1 ? one : many}`;

export function age(time) {
  const hours = (Date.now() - Date.parse(time)) / 3600000;
  if (hours < 1) return 'just now';
  return hours < 48 ? `${Math.round(hours)}h ago` : `${Math.round(hours / 24)}d ago`;
}

export const size = (length) => (length < 1000 ? `${length}c` : `${(length / 1000).toFixed(length < 9950 ? 1 : 0)}k`);
