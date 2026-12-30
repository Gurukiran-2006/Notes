const express=require("express");
const Router=express.Router();
const {signup,login,logout}=require("../controllers/authController");
const {loginLimiters,signupLimiter}=require("../utils/rateLimit");

const validate=require("../middlewares/validate");

const {signupSchema,loginSchema}=require("../validators/authValidator");

Router.post("/signup",signupLimiter,validate(signupSchema),signup);
Router.post("/login",...loginLimiters,validate(loginSchema),login);
Router.post("/logout",logout);


module.exports=Router;