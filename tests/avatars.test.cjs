const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

test('every profile picture is sorted into a series', () => {
  const s = fs.readFileSync(path.join(__dirname, '..', 'client.js'), 'utf8');
  const chars = s.slice(s.indexOf('const AVATAR_CHARS = ['));
  const src = chars.slice(0, chars.indexOf('\n];') + 3) + '\n' +
    s.slice(s.indexOf('const AVATAR_SERIES = {'), s.indexOf('function renderAvatarPicker()'));
  const { groups, series, total } = new Function('tt', src + ';return { groups: getAvatarGroups(), series: avatarSeries, total: AVATAR_CHARS.length }')(e => e);
  assert.equal(groups.reduce((n, g) => n + g.chars.length, 0), total);
  // Künftige Importe: Stichwort, sonst Titelteil vor dem „—“, sonst „Sonstige“
  assert.equal(series({ img: 'scenes/x/a.png', label: 'Akaza · Akaza Entrance' }), 'Demon Slayer');
  assert.equal(series({ img: 'scenes/x/a.png', label: 'Luffy · One Piece — Gear 5' }), 'One Piece');
  assert.equal(series({ img: 'scenes/x/a.png', label: 'Someone' }), 'Sonstige');
});
