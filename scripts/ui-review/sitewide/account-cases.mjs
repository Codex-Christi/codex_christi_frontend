export const accountCases=[];
for(const shop of [false,true]){
 const prefix=shop?'shop-':'main-';
 for(const view of ['signin','signup','forgot','reset','verify']){
  for(const phase of ['blank','invalid','busy','server-error','success'])accountCases.push({name:prefix+view+'-'+phase,view,shop,phase,state:['busy','server-error'].includes(phase)?phase:'populated'});
 }
 accountCases.push({name:prefix+'signup-details',view:'signup',shop,phase:'details'});
 accountCases.push({name:prefix+'verify-cooldown',view:'verify',shop,phase:'cooldown'});
 accountCases.push({name:prefix+'session-unavailable',view:'unavailable',shop});
}
for(const state of ['populated','empty','loading','error'])accountCases.push({name:'profile-'+state,view:'profile',state});
for(const state of ['populated','empty','loading','error'])accountCases.push({name:'account-'+state,view:'account',state});
for(const section of ['profile','security','preferences'])accountCases.push({name:'settings-'+section,view:'settings',section});
for(const state of ['empty','loading','error','pending','pending-error'])accountCases.push({name:'settings-'+state,view:'settings',state,section:state.startsWith('pending')?'security':'profile'});
for(const phase of ['edit','edit-invalid','edit-error','edit-busy','email','email-invalid','password','password-invalid','recovery'])accountCases.push({name:'settings-'+phase,view:'settings',section:['email','email-invalid','password','password-invalid','recovery'].includes(phase)?'security':'profile',phase,state:phase==='edit-error'?'server-error':phase==='edit-busy'?'busy':'populated'});
for(const state of ['populated','empty','loading','error'])accountCases.push({name:'shipping-'+state,view:'shipping',state});
for(const phase of ['edit','edit-invalid','edit-error','edit-busy'])accountCases.push({name:'shipping-'+phase,view:'shipping',phase,state:phase==='edit-error'?'server-error':phase==='edit-busy'?'busy':'populated'});
for(const state of ['populated','empty','loading','error','stale-error','pending','signed-out'])accountCases.push({name:'wishlist-'+state,view:'wishlist',state});
for(const phase of ['options','options-error','options-empty'])accountCases.push({name:'wishlist-'+phase,view:'wishlist',phase});

for(const phase of ['menu','tabs'])accountCases.push({name:'profile-'+phase,view:'profile',phase});
for(const phase of ['edit-discard','email-code','email-confirm','email-review','email-busy','email-error','password-code','password-busy','password-error','recovery-error'])accountCases.push({name:'settings-'+phase,view:'settings',phase,section:phase.startsWith('edit')?'profile':'security',state:phase.endsWith('busy')?'busy':phase.endsWith('error')?'server-error':'populated'});

for(const phase of ['edit-country','edit-save'])accountCases.push({name:'settings-'+phase,view:'settings',phase,section:'profile'});
for(const phase of ['edit-country','edit-save'])accountCases.push({name:'shipping-'+phase,view:'shipping',phase});

for(const shop of [false,true])accountCases.push({name:(shop?'shop-':'main-')+'session-unavailable-busy',view:'unavailable',shop,state:'busy'});
