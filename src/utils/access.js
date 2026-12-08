const ROLE_LEVEL={viewer:1,editor:2,owner:3};

const getRole=(note,userId)=>{
  const id=String(userId);
  if (String(note.owner)===id) 
    return "owner";
  const c = note.collaborators.find((c)=>String(c.user)===id);
  return c ? c.role:null;
};

const hasRole= (note,userId,minRole)=>{
  const role= getRole(note,userId);
  return role!== null && ROLE_LEVEL[role] >= ROLE_LEVEL[minRole];
};

module.exports = {ROLE_LEVEL,getRole,hasRole};