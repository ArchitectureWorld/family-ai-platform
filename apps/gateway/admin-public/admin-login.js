export function adminLoginState(error) {
 return error?.status === 401 ? 'login' : error?.status === 403 ? 'forbidden' : 'retry';
}

export function showAdminAccountForm({root, api, mode='login', onSuccess}) {
 root.replaceChildren();
 const title=document.createElement('h2');title.textContent=mode==='setup'?'设置管理员账号':'管理员登录';
 const hint=document.createElement('p');hint.textContent=mode==='setup'?'已验证管理员身份。请自行设置账号和密码，以后直接登录。':'使用管理员账号和密码登录。首次尚未设置账号时，需由已验证的管理员完成设置。';
 const form=document.createElement('form');form.className='activation-form';
 for(const [name,label,type,auto] of [['loginId','账号','text','username'],['password','密码','password',mode==='setup'?'new-password':'current-password'],...(mode==='setup'?[['confirmPassword','确认密码','password','new-password']]:[])]) {
  const field=document.createElement('label');field.className='field';const text=document.createElement('span');text.textContent=label;
  const input=document.createElement('input');input.name=name;input.type=type;input.autocomplete=auto;input.required=true;input.maxLength=name==='loginId'?64:128;input.minLength=name==='loginId'?3:12;
  field.append(text,input);form.append(field);
 }
 const button=document.createElement('button');button.type='submit';button.className='primary-button';button.textContent=mode==='setup'?'确认设置账号':'登录';
 const feedback=document.createElement('p');feedback.className='form-message';feedback.setAttribute('role','status');form.append(button,feedback);
 form.addEventListener('submit',async event=>{
  event.preventDefault();button.disabled=true;feedback.textContent='正在提交…';
  const values=Object.fromEntries(new FormData(form));
  if(mode==='setup'&&values.password!==values.confirmPassword){feedback.textContent='两次密码不一致。';button.disabled=false;return;}
  try {await (mode==='setup'?api.setupAccount(values):api.login(values));form.reset();await onSuccess();}
  catch(error){for(const input of form.querySelectorAll('input[type=password]'))input.value='';feedback.textContent=error?.code==='ADMIN_LOGIN_INVALID'?'账号或密码不正确。':error?.code==='ADMIN_LOGIN_THROTTLED'?'尝试过多，请稍后再试。':error?.code==='ADMIN_ACCOUNT_EXISTS'?'账号已经设置，请使用账号登录。':error?.code==='ADMIN_ACCOUNT_INPUT_INVALID'?'账号需3–64个字母数字或._-；密码至少12字符。':'暂时无法完成，请重试。';button.disabled=false;}
 });
 root.append(title,hint,form);form.querySelector('input')?.focus();
}
