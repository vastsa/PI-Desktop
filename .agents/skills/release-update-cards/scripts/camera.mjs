// Measure at committed shot boundaries, not continuously during a transition.
function rect(el, text) {
  if (!text) return el.getBoundingClientRect();
  const range = document.createRange(); range.selectNodeContents(el); return range.getBoundingClientRect();
}
function target(root, selector) {
  const el = root.matches(selector) ? root : root.querySelector(selector);
  if (!el || !el.checkVisibility({checkOpacity:true,checkVisibilityCSS:true})) throw new Error((el?'Hidden stage target: ':'Missing stage target: ') + selector);
  return el;
}
function visible(el, r, stage) {
  if (!r.width || !r.height) throw new Error('Empty target: ' + el.className);
  const boxes = [rect(stage), {left:0,top:0,right:innerWidth,bottom:innerHeight}];
  for (let p=el; p && p!==stage; p=p.parentElement) {
    const css=getComputedStyle(p);
    if (/(hidden|clip|auto|scroll)/.test(css.overflowX+' '+css.overflowY)) boxes.push(rect(p));
  }
  if (boxes.some(b=>r.left<b.left-2 || r.top<b.top-2 || r.right>b.right+2 || r.bottom>b.bottom+2)) throw new Error('Cropped target: ' + (el.className || el.tagName));
}
export function makeClock(signal) {
  return ms => new Promise((resolve,reject)=>{
    signal.throwIfAborted();
    const abort=()=>{clearTimeout(id);reject(signal.reason)};
    const id=setTimeout(()=>{signal.removeEventListener('abort',abort);resolve()},ms);
    signal.addEventListener('abort',abort,{once:true});
  });
}
export function createCamera(stage, root, signal, wait, fail) {
  let current={}, moving=false, dirty=false, animation;
  const overlay=document.createElement('div'); overlay.className='review-indicator'; overlay.hidden=true;
  document.body.append(overlay);
  function geometry(camera) {
    if (!camera.select) return 'none';
    const el=target(root,camera.select), b=rect(el,camera.text), stageBox=rect(stage), box=rect(root);
    if (!b.width || !b.height) throw new Error('Cannot frame empty '+camera.select);
    const m=new DOMMatrix(getComputedStyle(root).transform==='none'?undefined:getComputedStyle(root).transform);
    const scale=Math.min(camera.scale??1,(stageBox.width-16)*m.a/b.width,(stageBox.height-16)*m.d/b.height);
    const anchor=(size,extent,fraction)=>Math.max(extent/2+8,Math.min(size-extent/2-8,size*(fraction??0.5)));
    const x=stageBox.left+anchor(stageBox.width,scale*b.width/m.a,camera.anchorX)-(box.left-m.e)-scale*(b.left+b.width/2-box.left)/m.a;
    const y=stageBox.top+anchor(stageBox.height,scale*b.height/m.d,camera.anchorY)-(box.top-m.f)-scale*(b.top+b.height/2-box.top)/m.d;
    return 'translate('+x+'px,'+y+'px) scale('+scale+')';
  }
  function verify() {if(current.select){const el=target(root,current.select);visible(el,rect(el,current.text),stage)}}
  function settle() {root.style.transform=geometry(current);verify()}
  const observer=new ResizeObserver(()=>{
    if(signal.aborted)return;
    if(moving){dirty=true;return}
    try {settle()} catch(e){fail(e)}
  }); observer.observe(stage);observer.observe(root);
  root.style.transformOrigin='0 0';
  signal.addEventListener('abort',()=>{observer.disconnect();animation?.cancel();overlay.remove();root.style.removeProperty('transform');root.style.removeProperty('transform-origin')},{once:true});
  return {
    async frame(camera,ms) {
      signal.throwIfAborted();overlay.hidden=true;current=camera??current;moving=true;dirty=false;
      try {
        const before=getComputedStyle(root).transform;root.style.transform=geometry(current);
        const after=getComputedStyle(root).transform;
        if(ms && before!==after){animation=root.animate([{transform:before},{transform:after}],{duration:ms,easing:'cubic-bezier(.22,1,.36,1)'});await animation.finished}
        else if(ms) await wait(ms);
        signal.throwIfAborted(); if(dirty) settle();else verify();
      } finally {moving=false;animation=undefined}
    },
    point(selector){const el=target(root,selector),b=rect(el);visible(el,b,stage);overlay.hidden=false;overlay.dataset.kind='pointer';overlay.style.cssText='left:'+(b.left+b.width/2)+'px;top:'+(b.top+b.height/2)+'px'},
    line(selector){const el=target(root,selector),b=rect(el,true);visible(el,b,stage);overlay.hidden=false;overlay.dataset.kind='line';overlay.style.cssText='left:'+b.left+'px;top:'+b.bottom+'px;width:'+b.width+'px'},
    activate(selector){const el=target(root,selector);visible(el,rect(el),stage);if(!(el instanceof HTMLButtonElement)||el.disabled||el.type==='submit'&&el.form)throw new Error('Expected an enabled local stage button: '+selector);el.click()},
    check(expect,lang){if(!expect)return;const el=target(root,expect.select);visible(el,rect(el,!!expect.text),stage);if(expect.text&&!((el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement)?el.value:el.textContent).includes(expect.text[lang]))throw new Error('Unexpected text: '+expect.select);if(expect.attribute&&el.getAttribute(expect.attribute)!==expect.value)throw new Error('Unexpected '+expect.attribute+': '+expect.select)},
    checkText(text){const control=[...root.querySelectorAll('input,textarea')].find(el=>el.value===text);if(control){visible(control,rect(control),stage);if(control.scrollWidth>control.clientWidth+2||control.scrollHeight>control.clientHeight+2)throw new Error('Typed input clipped');return}
      const walker=document.createTreeWalker(root,NodeFilter.SHOW_TEXT);while(walker.nextNode())if(walker.currentNode.textContent.includes(text)){const el=walker.currentNode.parentElement;visible(el,rect(el,true),stage);return}throw new Error('Typed text not rendered in stage')},
  };
}
