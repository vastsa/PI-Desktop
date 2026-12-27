const button=document.querySelector('button')
button.onclick=async()=>{
  button.disabled=true
  const status=document.querySelector('[role=status]')
  try{
    await window.pluginBridge.invoke('design.open',{})
    status.textContent='已打开，请返回当前会话查看工作面板。'
  }catch{status.textContent='请先选择一个会话，再打开设计工坊。'}
  finally{button.disabled=false}
}
