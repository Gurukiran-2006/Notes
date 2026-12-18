//const jwt=require("jsonwebtoken");
const {verifyToken}=require("../utils/token");

const auth=(req,res,next)=>{
    try{
     const token=req.cookies.token;

     if(!token){
        return res.status(401).json({
            message:"No token,access Denied"
        });
     }
     //const decoded=jwt.verify(token,process.env.JWT_SECRET);
     const decoded=verifyToken(token);

     req.user=({id:decoded.id});

     next();

    }
    catch(err){
        console.error("AUTH ERROR:", err.message);  
        res.status(401).json({
            message:"Invalid or Expired token"
        });
    }
}

module.exports={auth};