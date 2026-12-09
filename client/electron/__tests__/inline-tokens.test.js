'use strict';
// 回复正文的行内切分：模型直接写的 <video>/<audio>/<img> 标签和音视频直链要画成播放器，不再露出半截 HTML
const test = require('node:test');
const assert = require('node:assert');

let T;
test.before(async () => {
  T = await import('../../src/lib/inline-tokens.js');
});

const POSTER = 'https://pbs.twimg.com/amplify_video_thumb/2130/img/a.jpg';
const SRC = 'https://video.twimg.com/amplify_video/2130/vid/avc1/1920x1080/G2E4.mp4?tag=29';

test('<video poster src> 是一个视频，带封面；前后文字照常', () => {
  const parts = T.tokenizeInline(`改的是这个。\n<video controls width="100%" poster="${POSTER}" src="${SRC}"></video>\n抠物体靠空间理解。`);
  const media = parts.filter((p) => p.type === 'media');
  assert.equal(media.length, 1);
  assert.deepEqual(media[0], { type: 'media', kind: 'video', src: SRC, poster: POSTER });
  // 封面地址不再被当成一张单独的图
  assert.equal(parts.filter((p) => p.type === 'image').length, 0);
  const text = parts.filter((p) => p.type === 'text').map((p) => p.value).join('');
  assert.ok(text.includes('改的是这个。'));
  assert.ok(text.includes('抠物体靠空间理解。'));
  assert.ok(!text.includes('<video'));
});

test('地址写在 <source> 里、没有闭合标签、属性用单引号也认', () => {
  const a = T.tokenizeInline(`<video controls><source src="${SRC}" type="video/mp4"></video>`);
  assert.deepEqual(a, [{ type: 'media', kind: 'video', src: SRC }]);
  const b = T.tokenizeInline(`看：<video src='${SRC}' controls>`);
  assert.equal(b[1].kind, 'video');
  assert.equal(b[1].src, SRC);
});

test('<audio> 和 <img> 标签', () => {
  const a = T.tokenizeInline('<audio controls src="/tmp/out/voice.mp3"></audio>');
  assert.deepEqual(a, [{ type: 'media', kind: 'audio', src: '/tmp/out/voice.mp3' }]);
  const i = T.tokenizeInline('<img src="https://x.test/a.png" alt="图">');
  assert.deepEqual(i, [{ type: 'image', kind: 'image', src: 'https://x.test/a.png', alt: '图' }]);
});

test('裸的音视频直链画成播放器；结尾标点还给正文', () => {
  const parts = T.tokenizeInline(`成片在这：${SRC}。`);
  assert.deepEqual(parts[1], { type: 'media', kind: 'video', src: SRC });
  assert.equal(parts[2].value, '。');
  assert.equal(T.tokenizeInline('https://x.test/a.mp3')[0].kind, 'audio');
});

test('没有地址的标签、别的标签原样当文字；图片和普通链接不变', () => {
  assert.deepEqual(T.tokenizeInline('<video controls></video>'), [{ type: 'text', value: '<video controls></video>' }]);
  assert.deepEqual(T.tokenizeInline('<div>hi</div>'), [{ type: 'text', value: '<div>hi</div>' }]);
  assert.equal(T.tokenizeInline('https://x.test/a.png')[0].type, 'image');
  assert.equal(T.tokenizeInline('https://x.test/page')[0].type, 'link');
  assert.equal(T.tokenizeInline('**粗体** 和 `code`')[0].type, 'bold');
});
