const form=document.querySelector('#reset-form');
const status=document.querySelector('#reset-status');
const button=form.querySelector('button');
let token=location.hash.slice(1);
history.replaceState(null,'',location.pathname);
if(/^[A-Za-z0-9_-]{43}$/.test(token)){
  form.hidden=false;
  status.textContent='请设置至少 12 个字符的新密码。';
}else token='';

form.addEventListener('submit',async event=>{
  event.preventDefault();
  if(!token||button.disabled)return;
  const fields=new FormData(form);
  const password=fields.get('password'),confirmPassword=fields.get('confirmPassword');
  if(password!==confirmPassword){
    status.textContent='两次输入的密码不一致。';
    return;
  }
  button.disabled=true;
  form.reset();
  status.textContent='正在重置密码…';
  try {
    const reply=await fetch('/api/v1/admin/account/reset',{
      method:'POST',credentials:'omit',cache:'no-store',redirect:'error',
      headers:{'Content-Type':'application/json','X-Family-AI-Web-Request':'1'},
      body:JSON.stringify({token,password,confirmPassword})
    });
    if(reply.status===400){
      status.textContent='密码不符合要求，请重新输入。';
      button.disabled=false;
      return;
    }
    status.textContent=reply.status===204?'密码已重置，请用原账号和新密码登录。':
      reply.status>=500?'暂时不能确认结果。请先用新密码登录一次，若不成功再联系管理员。':
      '链接无效、已使用或已过期，请联系管理员。';
  }catch{
    status.textContent='连接中断。请先用新密码登录一次，若不成功再联系管理员。';
  }
  token='';
  form.hidden=true;
});
