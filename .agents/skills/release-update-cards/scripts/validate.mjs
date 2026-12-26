import Ajv from 'ajv';
import { readFileSync } from 'node:fs';
import { plan } from './timeline.mjs';
const schema = name => JSON.parse(readFileSync(new URL('../schemas/' + name, import.meta.url)));
const ajv = new Ajv({ allErrors: true, strictRequired: false });
const validScene = ajv.compile(schema('scene.v1.json'));
const validCards = ajv.compile(schema('cards.json'));
function requireSchema(check, data, name) {
  if (!check(data)) throw new Error(name + ': ' + ajv.errorsText(check.errors));
}
export function validateScene(scene) {
  requireSchema(validScene, scene, 'Scene v1 (migrate legacy shots/beats)');
  if (new Set(scene.beats.map(b => b.id)).size !== scene.beats.length) throw new Error('duplicate beat id');
  for (const lang of ['zh-CN','en']) plan(scene, lang);
}
export function validateSpec(spec) {
  requireSchema(validCards, spec, 'cards');
  const {en, 'zh-CN': zh} = spec.locales;
  const ids = new Set(en.cards.map(card => card.id));
  if (ids.size !== en.cards.length || en.cards.length !== zh.cards.length) throw new Error('duplicate ids or locale count mismatch');
  en.cards.forEach((card,i) => {
    const other = zh.cards[i];
    if (other.id !== card.id || other.preview !== card.preview || other.paragraphs.length !== card.paragraphs.length) throw new Error('locale shape mismatch: ' + card.id);
  });
  for (const [id,m] of Object.entries(spec.meta?.cards ?? {})) {
    if (!ids.has(id)) throw new Error('unknown card: ' + id);
    if (m.scene) validateScene(m.scene);
  }
}
