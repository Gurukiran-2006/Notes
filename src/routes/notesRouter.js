    const express=require("express");

    const router=express.Router();

    const {auth}=require("../middlewares/authMiddleware");

    const {createNotes,getNotes,getNotesById,updateNotes,deleteNote,shareNote,unshareNote,getNotePresence}=require("../controllers/noteController");


    const validate=require("../middlewares/validate");
    const loadNote=require("../middlewares/loadNote");
    const {createNoteSchema,updateNoteSchema,shareNoteSchema}=require("../validators/notesValidator");
    
    router.use(auth);

    router.post("/",validate(createNoteSchema),createNotes);
    router.get("/",getNotes);
    router.get("/:id",loadNote("viewer"),getNotesById);
    router.patch("/:id",loadNote("editor"),validate(updateNoteSchema),updateNotes);
    router.delete("/:id",loadNote("owner"),deleteNote);
    router.post("/:id/share",loadNote("owner"),validate(shareNoteSchema),shareNote);
    router.delete("/:id/share/:userId",loadNote("owner"),unshareNote);

    router.get("/:id/presence", loadNote("viewer"), getNotePresence);

    module.exports=router;