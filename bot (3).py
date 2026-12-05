import os
import re
import base64
import requests
import telebot
from telebot import types

BOT_TOKEN = "9031744732:AAH7AzHkp-gb4jW0OGDnbgF7XyaGejVTx9Q"
BASE_BRIDGE = os.environ.get("BRIDGE_BASE_URL", "http://127.0.0.1:3050").rstrip("/")
PAIR_URL = f"{BASE_BRIDGE}/pair"
VIDEO_URL = f"{BASE_BRIDGE}/send-video-st"

bot = telebot.TeleBot(BOT_TOKEN)
waiting_for_phone = set()


def main_keyboard():
    markup = types.InlineKeyboardMarkup()
    markup.add(types.InlineKeyboardButton("📱 ربط الرقم", callback_data="link_phone"))
    markup.add(types.InlineKeyboardButton("📡 فحص حالة الربط", callback_data="check_status"))
    return markup


@bot.message_handler(commands=["start", "help"])
def send_welcome(message):
    text = (
        "أهلاً بك في بوت ربط واتساب والملصقات الصوتية:\n\n"
        "1️⃣ اضغط زر *ربط الرقم* بالأسفل وأرسل رقمك الدولي (مثال: `9639xxxxxxxx`) ليصلك كود الربط مباشرة.\n"
        "2️⃣ أرسل *فيديو قصير* هنا ليتم تحويله وإرساله لمحادثتك على واتساب.\n"
        "3️⃣ في واتساب (محادثة النفس): اكتب `.` لعرض الأوامر، وردّ على فيديو بـ `.stee`."
    )
    bot.reply_to(message, text, parse_mode="Markdown", reply_markup=main_keyboard())


@bot.callback_query_handler(func=lambda call: call.data == "link_phone")
def handle_link_phone_btn(call):
    chat_id = call.message.chat.id
    waiting_for_phone.add(chat_id)
    bot.answer_callback_query(call.id, "أرسل رقم هاتفك الآن")
    bot.send_message(
        chat_id,
        "📱 أرسل رقم هاتفك بصيغة دولية بدون `+` أو `00` (مثال: `963912345678`):",
        parse_mode="Markdown",
    )


@bot.callback_query_handler(func=lambda call: call.data == "check_status")
def handle_check_status_btn(call):
    chat_id = call.message.chat.id
    try:
        r = requests.get(f"{BASE_BRIDGE}/", timeout=10)
        info = r.json()
        if info.get("connected"):
            bot.answer_callback_query(call.id, "واتساب مربوط")
            bot.send_message(chat_id, f"✅ حساب واتساب مربوط وجاهز: `{info.get('jid')}`", parse_mode="Markdown")
        else:
            bot.answer_callback_query(call.id, "غير مربوط بعد")
            bot.send_message(chat_id, "⚠️ الجسر يعمل لكن حساب واتساب غير مربوط بعد. اضغط *ربط الرقم*.", parse_mode="Markdown", reply_markup=main_keyboard())
    except Exception as e:
        bot.answer_callback_query(call.id, "تعذر الاتصال بالجسر")
        bot.send_message(chat_id, f"❌ تعذر الوصول إلى الجسر: {e}")


@bot.message_handler(func=lambda m: m.chat.id in waiting_for_phone and m.text)
def handle_phone_input(message):
    chat_id = message.chat.id
    clean_phone = re.sub(r"\D", "", message.text.strip())

    if len(clean_phone) < 8:
        bot.reply_to(message, "⚠️ الرقم غير صحيح. أرسل رقمك الدولي الكامل بدون `+` (مثال: `963912345678`).")
        return

    waiting_for_phone.discard(chat_id)
    status_msg = bot.reply_to(message, "⏳ جاري طلب كود الربط من واتساب...")

    try:
        resp = requests.post(PAIR_URL, json={"phone": clean_phone}, timeout=30)
        data = resp.json()

        if resp.status_code == 200 and data.get("ok") and data.get("code"):
            code = data["code"]
            reply_text = (
                f"✅ تم إصدار كود الربط للرقم `{clean_phone}`:\n\n"
                f"🔑 الكود: `{code}`\n\n"
                "طريقة الإدخال في هاتفك:\n"
                "واتساب ← *الأجهزة المرتبطة* ← *ربط جهاز* ← *الربط برقم الهاتف بدلاً من ذلك*."
            )
            bot.edit_message_text(
                reply_text,
                chat_id=chat_id,
                message_id=status_msg.message_id,
                parse_mode="Markdown",
            )
        else:
            err = data.get("error", "تعذر الحصول على الكود")
            bot.edit_message_text(
                f"❌ فشل طلب الكود: {err}",
                chat_id=chat_id,
                message_id=status_msg.message_id,
            )
    except Exception as e:
        bot.edit_message_text(
            f"❌ حدث خطأ أثناء التواصل مع الجسر: {e}",
            chat_id=chat_id,
            message_id=status_msg.message_id,
        )


@bot.message_handler(content_types=["video", "animation"])
def handle_video(message):
    status_msg = bot.reply_to(message, "⏳ جاري إرسال الفيديو إلى جسر الواتساب وتحويله...")
    try:
        file_id = (
            message.video.file_id
            if message.content_type == "video"
            else message.animation.file_id
        )
        file_info = bot.get_file(file_id)
        downloaded = bot.download_file(file_info.file_path)
        b64_video = base64.b64encode(downloaded).decode("utf-8")

        resp = requests.post(VIDEO_URL, json={"videoBase64": b64_video}, timeout=60)
        data = resp.json()

        if resp.status_code == 200 and data.get("ok"):
            bot.edit_message_text(
                "✅ تم إرسال الملصق والصوت إلى محادثتك على واتساب!",
                chat_id=message.chat.id,
                message_id=status_msg.message_id,
            )
        else:
            bot.edit_message_text(
                f"❌ تعذر الإرسال: {data.get('error', 'خطأ غير معروف')}",
                chat_id=message.chat.id,
                message_id=status_msg.message_id,
            )
    except Exception as e:
        bot.edit_message_text(
            f"❌ حدث خطأ: {e}",
            chat_id=message.chat.id,
            message_id=status_msg.message_id,
        )


print("🤖 بوت التلجرام قيد التشغيل...")
bot.infinity_polling(skip_pending=True)
