const {z}=require("zod");

const signupSchema=z.object({
    name:z.string().trim().min(1,"Name is Required"),
    email:z.string().trim().email("Invalid email"),
    password:z.string().min(8,"password must be atleast 8 characters long"),
});

const loginSchema=z.object({
    email:z.string().trim().email("Invalid Credentials"),
    password:z.string().min(1,"Invalid Credentials")
});

module.exports={signupSchema,loginSchema};