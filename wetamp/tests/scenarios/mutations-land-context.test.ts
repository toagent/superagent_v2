import { test } from 'bun:test';
import { MUTATION_SHARDS, runMutations } from './mutations-runner';

test('known accident mutations (land-context) each fail a real generated scenario', async () => {
  await runMutations(MUTATION_SHARDS['land-context']);
}, 360_000);
