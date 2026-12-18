const jwt = require("jsonwebtoken");

const verifyToken=(token)=>{
    return jwt.verify(token,process.env.JWT_SECRET,{algorithms:["HS256"] });
}

module.exports={verifyToken};