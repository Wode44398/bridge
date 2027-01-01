import test from 'node:test';
import assert from 'node:assert/strict';
import { expandBatch } from './batch.mjs';
import { pace } from './scheduler.mjs';

test('批量模板从 1 开始编号，保留各项差异与显式关闭', () => {
  const list=expandBatch({ message:'第 {i}/{count} 项', speed:'fast', ultra:true, tasks:[
    {task_name:'t{i}',message:'A'}, {task_name:'t{i}',message:'B',speed:'standard',ultra:false},
  ]});
  assert.equal(list[0].message,'第 1/2 项\n\nA');
  assert.equal(list[1].task_name,'t2');
  assert.equal(list[1].speed,'standard');
  assert.equal(list[1].ultra,false);
  assert.equal(list[0].speed,'fast');
  assert.equal(expandBatch({message:'共用',count:64}).length,64);
});
test('启动前整体拒绝歧义、重复续跑与空说明', () => {
  for (const args of [{count:0},{count:257},{count:2,tasks:[{}]}, {tasks:[{message:'a'},{}]},
    {message:'go',tasks:[{agent_id:'one'},{agent_id:'one'}]}]) assert.throws(()=>expandBatch(args));
});
test('过载或限流减半，流畅时逐个恢复，最多八个一批', () => {
  assert.deepEqual([pace(8,90,false),pace(4,10,true),pace(1,100,true),pace(4,10,false),pace(8,0,false)], [4,2,1,5,8]);
});
