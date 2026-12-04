const {z}=require("zod");

const signupSchema=z.object({
    name:z.string().trim().min(1,"Name is Required"),
    email:z.string().trim().toLowerCase().email("Invalid email"),
    password:z.string().min(8,"password must be atleast 8 characters long")
    .max(72, "password must be at most 72 characters long")
});

const loginSchema=z.object({
    email:z.string().trim().toLowerCase().email("Invalid Credentials"),
    password:z.string().min(1,"Invalid Credentials")
});

module.exports={signupSchema,loginSchema};