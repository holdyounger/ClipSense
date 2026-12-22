const { test } = require('node:test')
const assert = require('node:assert/strict')
const { semanticEngine: engine } = require('../dist/main/semantic-engine')
const row = {id:'one',type:'text',text:'差旅费报销步骤'}
test('冷缓存不补算，敏感、手动和已删除的历史不参与召回', async () => {
  assert.deepEqual((await engine.search('报销流程',[row])).ids, [])
  await engine.embed(row.text)
  const result = await engine.search('报销流程',[row,{...row,id:'two',tags:['otp']},{...row,id:'three',origin:'manual'}])
  assert.deepEqual(result.ids,['one'])
  assert.equal(result.covered,1)
  assert.deepEqual((await engine.search('报销流程',[])).ids,[])
  assert.deepEqual((await engine.search('报销流程',[{...row,text:'编辑后的全新内容'}])).ids,[])
})
test('关闭后不返回已缓存结果',async () => {
  await engine.embed(row.text)
  engine.setEnabled(false)
  try { assert.deepEqual((await engine.search('报销流程',[row])).ids,[]) }
  finally { engine.setEnabled(true) }
})
test('IPC 只查指定范围，检索过程中删除的记录不返回',async () => {
  const {searchHistory} = require('../dist/main/history-search')
  await engine.embed(row.text)
  const history = [row,{...row,id:'two'}]
  assert.deepEqual((await searchHistory('报销流程',['one'],()=>history)).ids,['one'])
  const pending = searchHistory('报销流程',['one'],()=>history)
  history.shift()
  assert.deepEqual((await pending).ids,[])
})
