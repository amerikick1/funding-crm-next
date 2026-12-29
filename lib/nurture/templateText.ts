// The 9 nurture sequences, word for word from nurture-templates.md (user, 12/23). Change the wording only here.
// lib/nurture/templates.ts reads this text: "N. Name" starts a sequence, "Day N: subject" starts an email,
// each line is a paragraph, and lines that start with "* " or "1. " are a list.
export const TEMPLATE_TEXT = `
1. Offer follow-up
Day 1: Your offer for {BUSINESS}
Hi {FIRST-NAME},
Thanks for giving us the chance to review {BUSINESS}. I wanted to make sure your offer didn't get buried in your inbox.
Would you like to go through the amount, the payment and the total cost together? It takes about 10 minutes. Reply with a good time, or call me at [Phone].
Day 3: What would make this offer work?
Hi {FIRST-NAME},
When an offer sits for a few days, it's usually because of one of these:

* The payment is too high
* The amount isn't right
* The term is too short
* The timing is off

Which is closest for you? A one-word reply is enough, and I'll see what can be changed.
Day 5: Questions to ask about any offer
Hi {FIRST-NAME},
If you're comparing offers, ask each funder for these:

1. The total amount you'll pay back
2. The payment amount and how often it's taken
3. Every fee, and whether it comes out of your funding
4. What happens if you pay early

I'm happy to answer all four for ours. Want me to send them over?
Day 7: Does the payment fit your cash flow?
Hi {FIRST-NAME},
A good offer still has to work in your slow weeks. If you tell me what payment would feel comfortable, I'll check whether we can get closer to it.
I can't promise a change, but I'll give you a straight answer.
Day 9: Have your plans changed?
Hi {FIRST-NAME},
Do you still need funding for {BUSINESS}, or has something changed? If you need a different amount, or a later start, tell me and I'll work from that.
Day 11: Yes, no or later?
Hi {FIRST-NAME},
I don't want to keep emailing if this isn't useful. Just reply with one word:

* Yes: let's talk about the offer
* Later: check back with me next month
* No: close my file

Day 14: My last email about this offer
Hi {FIRST-NAME},
I haven't heard back, so this is my last follow-up for now. If you want to pick this up later, reply here. We may need newer bank statements, and the terms could be different.
Wishing you and {BUSINESS} a good season ahead.
2. Get bank statements
Day 1: We Need Your Bank Statements to Move Forward
Hi {FIRST-NAME},
We are working on funding for {BUSINESS} and need your last 3 months of business bank statements to move forward.
Please reply to this email with the full PDF statements from your bank. Once we have them, we can start reviewing your file right away.
Day 1: Quick Reminder - Bank Statements Needed
Hi {FIRST-NAME},
Just following up on my earlier email. We still need your last 3 months of bank statements for {BUSINESS} so we can review your file.
Reply to this email with the statements attached and we will get started.
Day 1: We Are Ready to Review {BUSINESS} - Just Need Statements
Hi {FIRST-NAME},
Your file is next in line for review, but we cannot proceed without your bank statements. Please send your last 3 months of business bank statements by replying to this email.
We want to get your options in front of you as soon as possible.
Day 2: Checking In - Have You Had a Chance to Pull Your Statements?
Hi {FIRST-NAME},
I wanted to check in and see if you have been able to pull together your bank statements. Most banks let you download them in a few minutes from your online banking.
Reply with your last 3 months attached and we will take it from there.
Day 2: Your Review Is on Hold Until We Receive Your Statements
Hi {FIRST-NAME},
Just wanted to let you know that your funding review for {BUSINESS} is currently on hold because we have not received your bank statements yet.
Send your last 3 months of business bank statements by replying to this email, and we can pick things back up right away.
Day 2: We Do Not Want You to Miss Out, {FIRST-NAME}
Hi {FIRST-NAME},
We have been seeing strong offers come through for businesses like yours, and I do not want {BUSINESS} to miss the window.
All we need is your last 3 months of bank statements. Reply to this email with them attached.
Day 3: Still Waiting on Your Statements for {BUSINESS}
Hi {FIRST-NAME},
We still have not received your bank statements. Without them, we cannot move your file forward or give you any numbers.
Please reply with your last 3 months of business bank statements so we can review your options.
Day 3: Need Help Getting Your Statements?
Hi {FIRST-NAME},
Sometimes downloading bank statements can be tricky. If you are having trouble finding them or are not sure what to send, just reply and let me know which bank you use. I can try to point you in the right direction.
Day 3: A Quick Reply Is All We Need
Hi {FIRST-NAME},
Even if you are not sure about moving forward yet, sending your statements does not commit you to anything. We just review the numbers and show you what is available.
Reply with your last 3 months attached, and there is no obligation.
Day 4: Your File Is Still Open, {FIRST-NAME}
Hi {FIRST-NAME},
Your funding file for {BUSINESS} is still open on our end, but we have not been able to move forward without your bank statements.
If you are still interested, reply with your last 3 months of statements and we will get right on it.
Day 4: We Have Lenders Ready to Review Your File
Hi {FIRST-NAME},
We have lenders standing by that work with businesses like {BUSINESS}, but they all require bank statements before they can make an offer.
Send your last 3 months by replying to this email and we can start getting quotes.
Day 4: Is There Something Holding You Back?
Hi {FIRST-NAME},
I have reached out a few times about your bank statements and wanted to check if something is holding you back. Whether it is timing, questions about the process, or anything else, just reply and let me know.
I am here to help however I can.
Day 5: Last Day - We Are Closing Files This Week
Hi {FIRST-NAME},
We are wrapping up open files this week, and yours for {BUSINESS} is one of them. If you are still interested in seeing what funding options are available, please send your bank statements today.
Reply with your last 3 months attached.
Day 5: Final Reminder for {BUSINESS}
Hi {FIRST-NAME},
This is my second to last email about your bank statements. If you would like us to review your file, reply today with your last 3 months of business bank statements.
If the timing is not right, no problem at all.
Day 5: Closing Your File for Now
Hi {FIRST-NAME},
I have not received your statements, so I am going to close your file for now. If you decide you want to explore funding later, just reply to this email with your bank statements and we will reopen it.
Wishing {BUSINESS} all the best.
3. Missing Bank Statements
4. Offer Not Accepted
Day 1: Thanks for considering our offer
Hi {FIRST-NAME},
I understand our offer wasn't the right fit, and I appreciate you taking the time to look at it.
Would you tell me the main reason? It could be the cost, payment, amount, term or timing. If there's something we can change, I'll look into it.
Day 3: If the payment was the problem
Hi {FIRST-NAME},
If the payment was too high, a smaller amount or a different term may bring it down. A longer term can also raise the total cost, so I'd show you both numbers side by side.
What payment would work for {BUSINESS}?
Day 5: Did you find another option?
Hi {FIRST-NAME},
Did you go with another funder? If so, I hope it works out well. If you're still deciding, I'm happy to help you compare the total payback, fees and payment schedule.
Day 7: Would a smaller amount help?
Hi {FIRST-NAME},
You don't have to take the full amount to cover your most important need. What would you fund first if you started smaller?
Send me a number and I'll check what's possible.
Day 9: Has anything changed at {BUSINESS}?
Hi {FIRST-NAME},
If your sales have grown or you've paid down a balance, it may be worth another review. Newer statements could change what you qualify for, though I can't guarantee a better offer.
Want me to take another look?
Day 11: When should I check back?
Hi {FIRST-NAME},
If now isn't the time, when would be better?

* Next month
* In 3 months
* Not interested

Reply with your choice and I'll follow it.
Day 14: I'll leave this with you
Hi {FIRST-NAME},
This is my last note about the offer. Thank you again for considering us. If {BUSINESS} needs funding in the future, reply here and we'll start with a fresh review.
5. In Underwriting
Stop this sequence as soon as a decision is made.
Day 1: Your file is in review
Hi {FIRST-NAME},
Good news: your file for {BUSINESS} is now with underwriting. They're reviewing your application and bank statements.
If we don't have your driver's license yet, please upload a clear photo of the front and back here: [Upload link]
I'll contact you if they need anything else.
Day 3: What underwriting looks at
Hi {FIRST-NAME},
While you wait, here's what's usually being checked:

* Your monthly deposits
* Your average balance
* Any current advances or loans
* Your business and ID details

If anything has changed since you applied, please tell me now so it doesn't cause a delay.
Day 5: Have we asked you for anything?
Hi {FIRST-NAME},
Your file is still in review. Please check your email and texts for any requests from us, since a missing document can hold things up.
Not sure if you owe us something? Reply and I'll check.
Day 7: Please check with us before taking new funding
Hi {FIRST-NAME},
If you're thinking about taking another advance or loan during the review, please talk to me first. It could change what you qualify for.
If you've already taken one, let me know so your file is accurate.
Day 9: Your file is still open
Hi {FIRST-NAME},
I know waiting is frustrating when you have plans to make. We don't have a final decision yet, and I'll contact you when we do.
If you have a deadline, reply with the date so I can let the team know.
Day 11: Get ready for a decision
Hi {FIRST-NAME},
We can't promise an approval, but it helps to know these ahead of time:

* The amount you really need
* The payment you can comfortably afford
* What you'd use the funds for first

Send me your answers and I'll add them to your file.
Day 14: Let's go over your file
Hi {FIRST-NAME},
Your review has taken longer than we'd like, and I'm sorry for the wait. Can we have a quick call so I can explain what's still open?
Send me a good time, or call [Phone].
6. Offer Accepted
Stop this sequence once the deal is funded.
Day 1: Congratulations! Here's what's next
Hi {FIRST-NAME},
Congratulations on accepting your offer! Here are the next steps:

1. You receive your agreement
2. You review and sign it
3. We complete the final checks
4. Your funds are sent if everything is approved

Please watch your inbox for the agreement.
Day 3: Before you sign your agreement
Hi {FIRST-NAME},
Please read the full agreement before signing, and make sure you understand:

* The amount you'll receive after fees
* The total you'll pay back
* The payment amount and schedule
* What happens if you miss a payment

If anything looks different from what we discussed, call me before you sign.
Day 5: Have these ready
Hi {FIRST-NAME},
To avoid delays, please have these ready:

* Driver's license
* Voided business check
* Most recent bank statement
* [Any other required item]

Upload them here: [Upload link]
Day 7: Any questions about the agreement?
Hi {FIRST-NAME},
If you haven't signed yet, is there something you'd like explained? You're also welcome to have your accountant or attorney look it over.
I'm at [Phone] if it's easier to talk.
Day 9: What's left on your file
Hi {FIRST-NAME},
We still need the following to finish: [Outstanding items].
If you've already sent everything, reply "done" and I'll double-check.
Day 11: Do you still want to go ahead?
Hi {FIRST-NAME},
Your funding isn't complete yet, so I wanted to check in. Do you still want to move forward? If you're having second thoughts, tell me what changed and we can talk it through.
Day 14: Let's decide what to do with your file
Hi {FIRST-NAME},
Your accepted offer is still not finalized. Please reply with one of these:

* Finish: help me complete the last steps
* Change: I'd like to discuss the terms
* Cancel: I no longer want this

If too much time passes, we may need to review your file again.
7. Funded
Day 1: Congratulations, {BUSINESS} is funded!
Hi {FIRST-NAME},
Congratulations! Thank you for trusting us with your funding.
Please check that the money has reached your account and that the amount matches your agreement. If anything looks wrong, call me at [Phone].
Day 3: Keep your payments simple
Hi {FIRST-NAME},
Three habits can help you avoid missed payments:

* Add your payment dates to your calendar
* Keep a cushion in the payment account
* Tell us before you change banks

Your payment amount and schedule are in your agreement. Need a copy? Just reply.
Day 5: Is the funding doing its job?
Hi {FIRST-NAME},
Have you been able to put the funds to work? I'd love to hear how it's helping {BUSINESS}, and if something hasn't gone as planned, I'd like to know that too.
Day 7: How did we do?
Hi {FIRST-NAME},
How was your experience with us? What went well, and what could we do better?
You can reply here, or leave an honest review: [Review link]
Day 9: If a payment is ever a problem
Hi {FIRST-NAME},
Every business has slow weeks. If you think you may miss a payment, contact us before it's due so we can talk about what may be possible.
Call [Phone] or reply to this email. It's much easier to help early.
Day 11: Know another business owner?
Hi {FIRST-NAME},
Do you know another business owner who's looking for funding? With their permission, send me their name and number, or give them mine: [Phone].
Thank you for thinking of us.
Day 14: I'm here when you need me
Hi {FIRST-NAME},
You're all set, so I'll stop the regular emails. Save my number for questions about your payments, balance or future plans: [Phone].
Thank you again, and I'm rooting for {BUSINESS}.
8. Renewal follow-up
Day 1: Checking In - New Funding Options for {BUSINESS}
Hi {FIRST-NAME},
It has been a while since we last worked together on funding for {BUSINESS}, and I wanted to reach out to see how things are going.
A lot has changed since then. We have added new lenders to our network and are seeing better terms, higher amounts, and more flexible options than what was available before.
If your business could use additional working capital, we would love the chance to work with you again. All we need to get started is your last 3 months of business bank statements so we can see what is available for you right now.
Just reply to this email with your statements and we will take it from there. No commitment, just a quick look to see what we can do.
Best,
Patrick Stuart
Allstate Fund Pros
(516) 321-0910
Day 3: Quick Question, {FIRST-NAME}
Hi {FIRST-NAME},
I wanted to follow up on my last email. I know it has been a while, but I wanted to make sure it did not get lost in your inbox.
We have been able to get some really strong deals done recently for businesses like yours, and I think it is worth taking a look at what is out there for you.
If you are open to it, just send over:

* Your last 3 months of business bank statements
* The amount you are looking for

That is all we need to pull some options together. No pressure at all, just wanted to make sure you knew the door is open.
Best,
Patrick Stuart
Allstate Fund Pros
(516) 321-0910
Day 6: Still Thinking About It?
Hi {FIRST-NAME},
I completely understand if the timing is not right. Business owners are busy, and funding is not always top of mind until you need it.
I just wanted to let you know that if anything comes up, whether it is a slow season, an unexpected expense, an opportunity to expand, or just some extra cash flow to stay ahead, we can usually move pretty quickly once we have your bank statements.
Reply anytime and we will pick it right up.
Best,
Patrick Stuart
Allstate Fund Pros
(516) 321-0910
Day 10: A Lot Has Changed Since We Last Worked Together
Hi {FIRST-NAME},
Since we last helped {BUSINESS}, we have brought on several new lenders with different programs. Some offer longer terms, some do higher amounts, and some have lower payments than what was available before.
If you are curious what your business might qualify for today, send us your last 3 months of bank statements and we will run the numbers. No obligation.
Best,
Patrick Stuart
Allstate Fund Pros
(516) 321-0910
Day 15: Would a Quick Call Be Easier?
Hi {FIRST-NAME},
I know emails can pile up, so I wanted to offer another option. If it is easier, we can do a quick 5-minute call and I can walk you through what is available for {BUSINESS} right now.
Just reply with a good time to chat, or send your latest bank statements and we will put some numbers together for you.
Either way, happy to help whenever the timing is right.
Best,
Patrick Stuart
Allstate Fund Pros
(516) 321-0910
Day 21: Last Note From Me for Now
Hi {FIRST-NAME},
This will be my last email for now. I do not want to crowd your inbox.
If your business ever needs working capital down the road, whether it is next week or next year, just reply to this email. We will still have your file on hand and can get things moving quickly.
Wishing you and {BUSINESS} all the best.
Best,
Patrick Stuart
Allstate Fund Pros
(516) 321-0910
9. New Lender Outreach
Day 1: Introducing Allstate Fund Pros
Hi {FIRST-NAME},
I'm [Your name] with Allstate Fund Pros. We help small businesses find working capital, and we're looking to add funding partners.
I'd like to learn whether {LENDER} is a fit for our merchants. Who handles new broker or ISO relationships?
Day 3: What does your ideal deal look like?
Hi {FIRST-NAME},
I only want to send you files that fit. Could you share your:

* Minimum monthly revenue
* Minimum time in business
* Minimum credit score
* Restricted industries and states
* Funding range and positions you take

A guideline sheet works too.
Day 5: A little about our deals
Hi {FIRST-NAME},
Here's a quick picture of what we work with:

* Typical request: [Range]
* Common industries: [Industries]
* Main states: [States]
* Average monthly volume: [Number of deals]

Does that overlap with what you're looking for?
Day 7: How do you like files submitted?
Hi {FIRST-NAME},
If we work together, I'd like our files to arrive complete. Do you prefer email or a portal, and which documents do you need up front?
Please also send your partner agreement so we can review it.
Day 9: Could we talk for 15 minutes?
Hi {FIRST-NAME},
A short call would help us both see if this makes sense. I'd like to cover your guidelines, turnaround times, commissions and renewals.
Are you free [Option 1] or [Option 2]?
Day 11: Is there someone better to contact?
Hi {FIRST-NAME},
If you don't handle new partners, could you point me to the right person? A name or email would be a big help.
Day 14: Closing the loop
Hi {FIRST-NAME},
I haven't heard back, so I'll stop here for now. If {LENDER} starts taking on new partners, I'd be glad to talk.
Thanks for your time.
`;
