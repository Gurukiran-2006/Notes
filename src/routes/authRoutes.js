const express=require("express");
const Router=express.Router();
const {signup,login,logout}=require("../controllers/authController");
const {loginLimiters,signupLimiter}=require("../utils/rateLimit");

const validate=require("../middlewares/validate");

const {signupSchema,loginSchema}=require("../validators/authValidator");

const {auth}=require("../middlewares/authMiddleware");
const User=require("../models/user");



Router.post("/signup",signupLimiter,validate(signupSchema),signup);
Router.post("/login",...loginLimiters,validate(loginSchema),login);
Router.post("/logout",logout);

Router.get("/me",auth,async(req,res)=>{
    const user=await User.findById(req.user.id);
    if(!user) return res.status(401).json({message:"User not found"});
    res.json({user:{id:user._id,name:user.name,email:user.email}});
});


module.exports=Router;