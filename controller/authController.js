const { validationResult } = require('express-validator')
const User = require('../model/user.js');
const jwt = require('jsonwebtoken')
const bcrypt = require('bcryptjs')
const admin = require('../firebase');
const nodemailer = require("nodemailer");
const logger = require("../logger.js");
const {
    getRequestToken,
    verifyRequestToken,
    issueSessionCookies,
} = require("../middleware/sessionCookie");
const dotenvb = require("dotenv").config();





//  FORGOT PASSWORD
const forgotPassword = async (req, res, next) => {
    const { email } = req.body;

    try {
        const user = await User.findOne({ email });
        if (!user) {
            const error = new Error("No account found with that email.");
            error.statusCode = 404;
            throw error;
        }

        // Create a short-lived reset token (15 mins)
        const resetToken = jwt.sign(
            { email: user.email, userId: user._id },
            process.env.JWT_SECRET,
            { expiresIn: "15m" }
        );

        const resetLink = `https://www.to-analytics.com/reset-password/${resetToken}`;

        // Set up mail transport
        const transporter = nodemailer.createTransport({
            service: "gmail",
            auth: {
                user: process.env.EMAIL_USER,
                pass: process.env.EMAIL_PASS,
            },
        });

        const mailOptions = {
            from: `"TO Analytics" <${process.env.EMAIL_USER}>`,
            to: email,
            subject: "Password Reset Request",
            text: `Click the link below to reset your password:\n\n${resetLink}\n\nThis link will expire in 15 minutes.`,
        };

        await transporter.sendMail(mailOptions);

        res.status(200).json({ message: "Password reset link sent to your email." });
    } catch (err) {
        if (!err.statusCode) err.statusCode = 500;
        next(err);
        console.log(err.message);
    }
};

// RESET PASSWORD
const resetPassword = async (req, res, next) => {
    const { token } = req.params;
    const { password } = req.body;

    try {
        // Verify JWT
        const decoded = jwt.verify(token, process.env.JWT_SECRET);
        const user = await User.findOne({ _id: decoded.userId, email: decoded.email });

        if (!user) {
            const error = new Error("Invalid token or user not found.");
            error.statusCode = 400;
            throw error;
        }

        // Hash new password
        const hashed = await bcrypt.hash(password, 12);
        user.password = hashed;
        await user.save();

        res.status(200).json({ message: "Password reset successful. You can now log in." });
    } catch (err) {
        if (err.name === "TokenExpiredError") {
            err.message = "Reset link has expired. Please request a new one.";
        }
        if (!err.statusCode) err.statusCode = 500;
        next(err);
    }
};

const signup = (req, res, next) => {
    const error = validationResult(req);
    if (!error.isEmpty()) {
        // const error = new Error("vaildation failed data please fill up!!!!!")
        const error = new Error("Account already existing!!!!!")
        error.statusCode = 422;
        throw error
    }
    const { email, name, password } = req.body;
    // check if user exist first 

    bcrypt.hash(password, 12).then(hased => {
        const user = new User({
            name: name,
            email: email,
            provider: "email and password",
            password: hased
        })
        return user.save().then((result) => {
            const token = jwt.sign(
                { email: result.email, userId: result._id.toString() },
                process.env.JWT_SECRET,
                { expiresIn: process.env.JWT_TIME || "1d" },
            );
            const csrfToken = issueSessionCookies(res, token);
            res.status(201).json({
                message: 'Account created',
                data: { id: result._id.toString(), name: result.name, email: result.email },
                csrfToken,
                ...(req.get("Origin") ? {} : { token }),
            })
            console.log('welcome to To!!!!!!!!!!!!!!!!!!!!!')
        })
    }).catch((err) => {
        if (!err.statusCode) {
            err.statusCode = 500;
        }
        next(err)
        console.log(err.message)
    })

}


const login = (req, res, next) => {
    // check vaildation
    // check if user exist 
    // check for token
    const email = String(req.body.email || "").trim().toLowerCase();
    const { password } = req.body;
    if (!email || typeof password !== "string" || !password) {
        return res.status(400).json({ message: "Email and password are required." });
    }
    let loadedUser;
    User.findOne({ email: email }).select("+password").then((user) => {
        if (!user || typeof user.password !== "string" || !user.password) {
            const error = new Error("Login error: Verify your email and password or create an account");
            error.statusCode = 401;
            throw error;
        }
        loadedUser = user;
        return bcrypt.compare(password, user.password)
    }).then(isEqaul => {
        if (!isEqaul) {
            const error = new Error("Password unrecognized. Retry or reset your password!!!");
            error.statusCode = 403;
            throw error;
        }
        const token = jwt.sign({ email: loadedUser.email, userId: loadedUser._id.toString(), purpose: "sign-in" },
            // 'sfcdhbvdhs vsdvjsvsvvd',
            process.env.JWT_SECRET,
            {
                expiresIn: process.env.JWT_TIME || "1d"
            })
        // logger.info({
        //     event: "signup_success",
        //     email: newUser.email,
        //     ip: req.ip
        // });

        logger.info({
            event: "login_success",
            email: loadedUser.email,
            ip: req.ip,
        });
        const csrfToken = issueSessionCookies(res, token);
        res.status(200).json({
            message: 'welcome',
            email: loadedUser.email,
            data: { id: loadedUser._id.toString(), name: loadedUser.name, email: loadedUser.email },
            csrfToken,
            ...(req.get("Origin") ? {} : { token }),
        })

    }).catch((err) => {
        if (!err.statusCode) {
            err.statusCode = 500;
        }
        next(err)
        console.log(err.message)
    })
}


const userInfo = async (req, res, next) => {
    const requestToken = getRequestToken(req);
    if (!requestToken.token) {
        return res.status(401).json({
            message: "Please sign in to continue.",
        });
    }
    try {
        const verified = verifyRequestToken(req);
        return res.status(200).json({
            token: verified.claims
        })
    } catch (err) {
        if (requestToken.source !== "bearer" && ["JsonWebTokenError", "TokenExpiredError", "NotBeforeError"].includes(err?.name)) {
            return res.status(401).json({ message: "Your session is invalid or has expired." });
        }
        try {
            if (requestToken.source !== "bearer") throw err;
            const decodeValue = await admin.auth().verifyIdToken(requestToken.token);
            if (decodeValue) {
                return res.status(200).json({
                    token: decodeValue
                })
            }
            return res.json({ message: "un Authorization by users" })
        } catch (err) {
            console.log("error for admin google", err.message)
        }
        return res.status(401).json({ message: "Your session is invalid or has expired." });
    }

}
function escapeRegex(value) {
    return String(value || "").replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

async function verifyAdminRequest(req) {
    const requestToken = getRequestToken(req);
    if (!requestToken.token) {
        const error = new Error(
            "Please sign in to continue.",
        );

        error.statusCode = 401;
        throw error;
    }

    let decodedUser;

    try {
        decodedUser = verifyRequestToken(req).claims;
    } catch (jwtError) {
        try {
            if (requestToken.source !== "bearer") throw jwtError;
            decodedUser =
                await admin.auth().verifyIdToken(requestToken.token);
        } catch (firebaseError) {
            const error = new Error(
                "Your login session is invalid or has expired.",
            );

            error.statusCode = 401;
            throw error;
        }
    }

    const userEmail = String(
        decodedUser?.email ||
        decodedUser?.user?.email ||
        "",
    )
        .trim()
        .toLowerCase();

    const adminEmails = [
        ...String(process.env.ADMIN_EMAILS || "t.oanalyticsllc@gmail.com,toanalyticsllc@gmail.com")
            .split(",")
            .map((email) => email.trim().toLowerCase()),
        "admin@gmail.com",
    ].filter(Boolean);

    if (!adminEmails.length) {
        const error = new Error(
            "ADMIN_EMAILS is not configured on the server.",
        );

        error.statusCode = 500;
        throw error;
    }

    if (
        !userEmail ||
        !adminEmails.includes(userEmail)
    ) {
        const error = new Error(
            "You are not permitted to view all students.",
        );

        error.statusCode = 403;
        throw error;
    }

    return decodedUser;
}

const getAllStudents = async (
    req,
    res,
) => {
    try {
        await verifyAdminRequest(req);

        const search = String(
            req.query.search || "",
        ).trim();

        const provider = String(
            req.query.provider || "all",
        )
            .trim()
            .toLowerCase();

        const requestedLimit = Number.parseInt(
            req.query.limit,
            10,
        );

        const limit = Number.isFinite(requestedLimit)
            ? Math.min(Math.max(requestedLimit, 1), 500)
            : 500;

        const query = {};

        if (search) {
            const safeSearch = escapeRegex(search);
            const searchRegex = new RegExp(
                safeSearch,
                "i",
            );

            query.$or = [
                {
                    name: searchRegex,
                },
                {
                    email: searchRegex,
                },
                {
                    provider: searchRegex,
                },
            ];
        }

        if (provider !== "all") {
            query.provider = new RegExp(
                `^${escapeRegex(provider)}$`,
                "i",
            );
        }

        const students = await User.find(query)
            .select(
                [
                    "-password",
                    "-resetToken",
                    "-resetTokenExpiration",
                    "-passwordResetToken",
                    "-passwordResetExpires",
                    "-__v",
                ].join(" "),
            )
            .sort({
                createdAt: -1,
                date: -1,
                _id: -1,
            })
            .limit(limit)
            .lean();

        const total = await User.countDocuments(
            query,
        );

        return res.status(200).json({
            response: students,
            total,
        });
    } catch (error) {
        console.error(
            "Failed to retrieve students:",
            error,
        );

        return res
            .status(error.statusCode || 500)
            .json({
                message:
                    error.message ||
                    "Unable to retrieve students.",
            });
    }
};
const googleMobileAuth = async (req, res, next) => {
    try {
        const { email, name } = req.googleIdentity;
        let user = await User.findOne({ email });
        if (!user) {
            try {
                user = await User.create({ email, name, provider: 'google' });
            } catch (error) {
                if (error.code !== 11000) throw error;
                user = await User.findOne({ email });
                if (!user) throw error;
            }
        }
        const token = jwt.sign({ email: user.email, userId: user._id.toString(), purpose: "sign-in" },
            process.env.JWT_SECRET, { expiresIn: process.env.JWT_TIME || "1d" });
        return res.status(200).json({ token, email: user.email, data: { name: user.name, email: user.email } });
    } catch (error) { next(error); }
};

const googleAuth = async (req, res, next) => {
    try {
        const { email, name } = req.googleIdentity;
        let user = await User.findOne({ email });
        if (!user) {
            try {
                user = await User.create({ name, email, provider: "google" });
            } catch (error) {
                if (error.code !== 11000) throw error;
                user = await User.findOne({ email });
                if (!user) throw error;
            }
        }

        const token = jwt.sign(
            { email: user.email, userId: user._id.toString() },
            process.env.JWT_SECRET,
            { expiresIn: process.env.JWT_TIME || "1d" },
        );
        const csrfToken = issueSessionCookies(res, token);
        return res.status(200).json({
            email: user.email,
            user: { id: user._id.toString(), name: user.name, email: user.email },
            provider: "google",
            csrfToken,
        });

    } catch (err) {
        if (!err.statusCode) {
            err.statusCode = 500;
        }
        next(err);
        console.error(err.message);
    }
}

module.exports = {
    googleAuth,
    googleMobileAuth,
    getAllStudents,
    signup,
    forgotPassword,
    resetPassword,
    login,
    userInfo
}





// try {
//     // i want the token then the users infomation and display the name or gmail;
//     const token = req.headers.authorization.split(' ')[1];
//     const googlefirebasetoken = await admin.auth().verifyIdToken(token);
//     const jwttoken = jwt.verify(token, 'sfcdhbvdhs vsdvjsvsvvd');

//     if (googlefirebasetoken.firebase.identities === "google.com") {
//         res.status(200).json({
//             firebase: googlefirebasetoken
//         })
//         next()
//     }
//     else  if(jwttoken){

//         return res.status(200).json({
//             jwt_token: jwttoken,
//         })
//     }







// } catch (err) {
//     if (!err.statusCode) {
//         err.statusCode = 500;
//     }
//     next(err)
//     console.log(err.message)
// }
