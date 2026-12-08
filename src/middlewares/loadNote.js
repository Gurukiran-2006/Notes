const mongoose = require("mongoose");
const Note = require("../models/notes");
const {getRole,ROLE_LEVEL} = require("../utils/access");

const loadNote = (minRole)=>async (req, res, next) => {
  if (!mongoose.isValidObjectId(req.params.id)) {
    return res.status(400).json({ message: "Invalid note id" });
  }

  const note = await Note.findById(req.params.id);
  const role = note ? getRole(note,req.user.id) : null;

  // Same response for "doesn't exist" and "no access", so ids can't be probed
  if (!note || !role) {
    return res.status(404).json({ message: "Note not found" });
  }
  if (ROLE_LEVEL[role] < ROLE_LEVEL[minRole]) {
    return res.status(403).json({ message: "You don't have permission to do that" });
  }

  req.note = note;
  req.role = role;
  next();
};

module.exports = loadNote;