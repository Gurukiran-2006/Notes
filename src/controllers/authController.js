const bcrypt=require("bcrypt");
const User=require("../models/user");
const jwt=require("jsonwebtoken");

const cookieFlags={
  httpOnly: true,
  secure: process.env.COOKIE_SECURE === "true",   // true in production over HTTPS
  sameSite: process.env.COOKIE_SAMESITE || "lax", // "none" only if the frontend is on a different site (needs secure)
};

const signup=async(req,res)=>{
    try{
     const {name,email,password}=req.body;

     if(!name || !email || !password){
        return res.status(400).json({
         message:"All Fields are Required"
        });
     }

     const existing=await User.findOne({email});

     if(existing){
        return res.status(409).json({
            message:"User Already Exists"
        });
     }

     const hashedPassword=await bcrypt.hash(password,10);
     const user=await User.create({
        name,
        email,
        password:hashedPassword
     });

     res.status(201).json({
        message:"Signup Successfull",
        user:{
            id:user._id,
            name:user.name,
            email:user.email
        },
     });

    }
    catch(err){
        console.error(err);
         if (err.code === 11000) {
         return res.status(409).json({ message: "User Already Exists" });
        }
        
        res.status(500).json({
            message:"Internal Server Error"
        });
    }
}

const login=async(req,res)=>{
    try{
     const {email,password}=req.body;

     if(!email || !password){
        return res.status(400).json({
           message:"All Fields are Required" 
        });
     }

     const user=await User.findOne({email});
     if(!user){
        return res.status(401).json({
            message:"Invalid Credentials"
        });
     }

     const isMatch=await bcrypt.compare(password,user.password);
     if(!isMatch){
       return res.status(401).json({
        message:"Invalid Credentials"
       });
     }

     const token=jwt.sign(
        {id:user._id,},
        process.env.JWT_SECRET,
        {expiresIn:"7d"}
     );

     res.cookie("token",token,{
        httpOnly:true,
        secure:process.env.NODE_ENV==="production",
        sameSite:"strict",
        maxAge:7*24*60*60*1000
     });

     res.json({
        message:"Login successfull",
        user:{
            id:user._id,
            name:user.name,
            email:user.email
        }
     });

    }
    catch(err){
        console.error(err);
        res.status(500).json({
            message:"Internal Server Error"
        });
    }
};

const logout=(req,res)=>{
    res.clearCookie("token",
        {
            httpOnly:true,
            secure:process.env.NODE_ENV==="production",
            sameSite:"strict"
        });

        res.json({
            message:"logout successfull"
        });
};

module.exports={signup,login,logout};