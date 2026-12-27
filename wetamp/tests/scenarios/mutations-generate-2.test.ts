import { test } from 'bun:test';
import { MUTATION_SHARDS, runMutations } from './mutations-runner';

test('known accident mutations (generate-2) each fail a real generated scenario', async () => {
  await runMutations(MUTATION_SHARDS['generate-2']);
}, 360_000);
