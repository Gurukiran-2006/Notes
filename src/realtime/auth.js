const Note=require("../models/notes");
const {getRole}=require("../utils/access");
const {verifyToken}=require("../utils/token");
const User = require("../models/user");
const { cleanName } = require("./presence");

// Turns "a=1; token=xyz" into { a: "1", token: "xyz" }
const parseCookies = (header) => {
  const out = Object.create(null);
  for (const part of header.split(";")) {
    const i = part.indexOf("=");
    if (i < 0) continue;

    const key = part.slice(0, i).trim();
    let value = part.slice(i + 1).trim();
    if (value.startsWith('"') && value.endsWith('"')) value = value.slice(1, -1);
    try {
      value = decodeURIComponent(value);
    } catch (err) {
      // keep the raw value if it isn't valid URL-encoding
    }
    if (!(key in out)) out[key] = value; // the first one wins, like browsers do
  }
  return out;
};

//block cross-site website hijacking from other sites
const isOriginAllowed=(req)=>{
    const origin=req.headers.origin;
    if(!origin) return true;

    const allowed=(process.env.CLIENT_ORIGINS || "")
    .split(",")
    .map((s)=>s.trim())
    .filter(Boolean);

    if(allowed.length===0) return process.env.NODE_ENV!=="production";
    return allowed.includes(origin);
};

const getUserFromRequest=(req)=>{
    const raw=req.headers.cookie;
    if(!raw) return null;

    const token = parseCookies(raw).token;
    if(!token) return null;

    try{
        const decoded=verifyToken(token);
        return {id:String(decoded.id),exp:decoded.exp};
    }
    catch(err){
        return null;
    }
};

const getRoleForNote=async(noteId,userId)=>{
    const note=await Note.findById(noteId).select("owner collaborators").lean();
    
    if(!note) return null;
    return getRole({...note,collaborators:note.collaborators || []},userId);
};

// The display info the server will stamp onto this user's presence
const getProfile = async (userId) => {
  const user = await User.findById(userId).select("name email").lean();
  if (!user) return null; // account no longer exists
  return { name: cleanName(user.name || (user.email || "").split("@")[0]) };
};

module.exports={isOriginAllowed,getUserFromRequest,getRoleForNote,getProfile};