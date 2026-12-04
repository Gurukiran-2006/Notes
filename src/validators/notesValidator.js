const {z}=require("zod");

const createNoteSchema=z.object({
    title:z.string().trim().min(1,"Title is Required").max(200, "Title is too long"),
    content:z.string().max(10000, "Content is too long").optional(),
    tags:z.array(z.string().trim().min(1).max(30)).max(10,"Too many tags").optional()
});

const updateNoteSchema=createNoteSchema.extend({
    isPinned:z.boolean().optional()
}).partial();

module.exports={createNoteSchema,updateNoteSchema};