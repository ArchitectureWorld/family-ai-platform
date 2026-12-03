const form=document.querySelector('#recovery-form'),status=document.querySelector('#recovery-status');
let credential=window.location.hash.slice(1);
// Remove before requests; never store or log the fragment credential.
window.history.replaceState(null,'',window.location.pathname);
if(!/^[A-Za-z0-9_-]{43}$/.test(credential)){credential='';status.textContent='恢复链接缺失或无效，请联系运维核验所有者后重新提供。';}
else{form.hidden=false;status.textContent='账号需3–64个字母数字或._-；密码至少12字符，两次输入需一致。';}
form.addEventListener('submit',async event=>{
 event.preventDefault();if(!credential)return;const fields=new FormData(form),button=form.querySelector('button');button.disabled=true;status.textContent='正在确认并设置账号…';
 try{const response=await fetch('/api/v1/admin/account/recover',{method:'POST',credentials:'same-origin',headers:{'Content-Type':'application/json','X-Family-AI-Web-Request':'1'},body:JSON.stringify({token:credential,loginId:fields.get('loginId'),password:fields.get('password'),confirmPassword:fields.get('confirmPassword')})});
  if(response.status===201){credential='';form.reset();window.location.replace('/admin/');return;}
  form.querySelector('[name=password]').value='';form.querySelector('[name=confirmPassword]').value='';
  if(response.status===400){status.textContent='账号格式或密码确认不正确，请重新输入。';button.disabled=false;return;}
  credential='';form.hidden=true;status.textContent=response.status===409?'账号已经设置，请使用账号密码登录。':response.status>=500?'暂时无法确认恢复结果。如已提交，请先使用刚设置的账号密码登录，或请运维核实。':'恢复链接已失效、已使用或被锁定，请联系运维重新核验。';
 }catch{credential='';form.reset();form.hidden=true;status.textContent='连接中断，恢复结果尚未确认。请先尝试刚设置的账号密码登录，或请运维核实。';}
});
