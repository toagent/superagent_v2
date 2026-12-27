import { test } from 'bun:test';
import { MUTATION_SHARDS, runMutations } from './mutations-runner';

test('known accident mutations (sa-check-1) each fail a real generated scenario', async () => {
  await runMutations(MUTATION_SHARDS['sa-check-1']);
}, 360_000);
